use bytes::Bytes;
use proptest::prelude::*;
use web_stream::{
    Message,
    codec::{Decoder, FrameEvent, encode, encode_frame},
    model::{self, Effect, Event, State},
};

fn messages() -> impl Strategy<Value = Message> {
    prop_oneof![
        any::<String>().prop_map(Message::Text),
        prop::collection::vec(any::<u8>(), 0..4096).prop_map(|v| Message::Binary(Bytes::from(v))),
        prop::collection::vec(any::<u8>(), 0..4096).prop_map(|v| Message::Metadata(Bytes::from(v))),
    ]
}

proptest! {
    #[test]
    fn message_sequences_ignore_input_batch_boundaries(
        messages in prop::collection::vec(messages(), 0..20),
        widths in prop::collection::vec(1usize..128, 1..30),
    ) {
        let wire: Vec<u8> = messages.iter().flat_map(|m| encode(m, 65536).unwrap()).collect();
        let mut decoder = Decoder::new(65536);
        let mut observed = Vec::new();
        let mut start = 0;
        for width in widths.iter().cycle() {
            if start == wire.len() { break; }
            let end = (start + width).min(wire.len());
            decoder.feed(&wire[start..end]).unwrap();
            while let Some(event) = decoder.next_event().unwrap() {
                if let FrameEvent::Message(m) = event { observed.push(m); }
            }
            start = end;
        }
        decoder.finish().unwrap();
        prop_assert_eq!(observed, messages);
    }

    #[test]
    fn fragmented_metadata_preserves_payload(
        payload in prop::collection::vec(any::<u8>(), 0..4096), split in any::<usize>(),
    ) {
        let cut = split % (payload.len() + 1);
        let mut decoder = Decoder::new(4096);
        decoder.feed(&encode_frame(3, false, &payload[..cut])).unwrap();
        decoder.feed(&encode_frame(9, true, b"ping")).unwrap();
        decoder.feed(&encode_frame(0, true, &payload[cut..])).unwrap();
        prop_assert_eq!(decoder.next_event().unwrap(), Some(FrameEvent::Ping(Bytes::from_static(b"ping"))));
        prop_assert_eq!(decoder.next_event().unwrap(), Some(FrameEvent::Message(Message::Metadata(Bytes::from(payload)))));
        prop_assert!(decoder.next_event().unwrap().is_none());
        decoder.finish().unwrap();
    }

    #[test]
    fn arbitrary_input_never_panics(data in prop::collection::vec(any::<u8>(), 0..2048)) {
        let mut decoder = Decoder::new(1024);
        decoder.feed(&data).unwrap();
        while let Ok(Some(_)) = decoder.next_event() {}
        let _ = decoder.finish();
    }

    #[test]
    fn lifecycle_invariants_hold_for_event_sequences(
        events in prop::collection::vec((0u8..9, any::<u64>()), 0..200),
    ) {
        let mut state = State::default();
        for (kind, n) in events {
            let before = state.clone();
            let event = match kind {
                0 => Event::ReceiveEof,
                1 => Event::ReceiveError(web_stream::Error::Aborted),
                2 => Event::WriteEof,
                3 => Event::SubmitSend,
                4 => Event::CancelReceive,
                5 => Event::Charge { bytes: n, limit: 4096 },
                6 => Event::Consume { bytes: n },
                _ => Event::Release,
            };
            let effects = model::step(&mut state, event);
            if before.receive_terminal.is_some() { prop_assert_eq!(&state.receive_terminal, &before.receive_terminal); }
            if before.send_eof || before.released { prop_assert!(!effects.contains(&Effect::AcceptSend)); }
            if before.released { prop_assert!(!effects.contains(&Effect::ReleaseTransport)); }
            prop_assert!(state.used_credit <= 4096);
        }
    }
}

#[test]
fn known_wire_vectors_and_length_boundaries() {
    assert_eq!(
        &encode(&Message::Text("hi".into()), 8).unwrap()[..],
        &[0x81, 2, b'h', b'i']
    );
    assert_eq!(
        &encode(&Message::Metadata(Bytes::new()), 0).unwrap()[..],
        &[0x83, 0]
    );
    for n in [0, 1, 125, 126, 127, 65535, 65536] {
        let message = Message::Binary(Bytes::from(vec![42; n]));
        let wire = encode(&message, n).unwrap();
        let mut decoder = Decoder::new(n);
        decoder.feed(&wire).unwrap();
        assert_eq!(
            decoder.next_event().unwrap(),
            Some(FrameEvent::Message(message))
        );
        decoder.finish().unwrap();
    }
}

#[test]
fn rejects_huge_declared_length_before_payload_and_partial_eof() {
    let mut decoder = Decoder::new(1024);
    decoder
        .feed(&[0x82, 127, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
        .unwrap();
    assert_eq!(decoder.next_event(), Err(web_stream::Error::Limit));
    let mut decoder = Decoder::new(1024);
    decoder.feed(&[0x82, 2, 1]).unwrap();
    assert!(decoder.next_event().unwrap().is_none());
    assert!(decoder.finish().is_err());
}
