use proptest::prelude::*;
use std::{
    io::Write,
    process::{Command, Stdio},
};
use web_stream::{
    Error,
    model::{self, Effect, Event, State},
};

proptest! {
    #![proptest_config(ProptestConfig { cases: 24, ..ProptestConfig::default() })]
    #[test]
    #[ignore = "scripts/check.sh compiles the Lean reference and runs this test explicitly"]
    fn rust_matches_executable_lean_model(events in prop::collection::vec((0u8..8, any::<u64>(), any::<u64>()), 0..100)) {
        let mut state = State::default();
        let mut input = String::new();
        let mut expected = String::new();
        for (kind, bytes, limit) in events {
            let (event, line) = match kind {
                0 => (Event::ReceiveEof, "eof".into()),
                1 => (Event::ReceiveError(Error::Aborted), "error".into()),
                2 => (Event::WriteEof, "write_eof".into()),
                3 => (Event::SubmitSend, "send".into()),
                4 => (Event::CancelReceive, "cancel".into()),
                5 => (Event::Charge {bytes,limit}, format!("charge {bytes} {limit}")),
                6 => (Event::Consume {bytes}, format!("consume {bytes}")),
                _ => (Event::Release, "release".into()),
            };
            input.push_str(&line); input.push('\n');
            let effects = model::step(&mut state, event);
            let terminal = match state.receive_terminal { None => "open", Some(Ok(())) => "clean", Some(Err(_)) => "failed" };
            let effects = effects.iter().map(|e| match e {
                Effect::AcceptSend => "accept", Effect::Reject => "reject", Effect::QueueEof => "eof",
                Effect::NotifyTerminal => "terminal", Effect::ReleaseTransport => "release",
            }).collect::<Vec<_>>().join(",");
            expected.push_str(&format!("{terminal} {} {} {} {effects}\n",state.send_eof,state.released,state.used_credit));
        }
        let mut child = Command::new("lean").args(["--run", "verification/Trace.lean"])
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        let result = child.wait_with_output().unwrap();
        prop_assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
        prop_assert_eq!(String::from_utf8(result.stdout).unwrap(), expected);
    }
}
