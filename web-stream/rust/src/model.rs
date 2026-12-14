//! Pure lifecycle/accounting model. The async driver interprets its effects.
use crate::Error;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct State {
    pub receive_terminal: Option<Result<(), Error>>,
    pub send_eof: bool,
    pub released: bool,
    pub used_credit: u64,
}

#[derive(Clone, Debug)]
pub enum Event {
    ReceiveEof,
    ReceiveError(Error),
    WriteEof,
    SubmitSend,
    CancelReceive,
    Charge { bytes: u64, limit: u64 },
    Consume { bytes: u64 },
    Release,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    AcceptSend,
    Reject,
    QueueEof,
    NotifyTerminal,
    ReleaseTransport,
}

pub fn step(state: &mut State, event: Event) -> Vec<Effect> {
    match event {
        Event::ReceiveEof | Event::ReceiveError(_) if state.receive_terminal.is_some() => vec![],
        Event::ReceiveEof => {
            state.receive_terminal = Some(Ok(()));
            vec![Effect::NotifyTerminal]
        }
        Event::ReceiveError(error) => {
            state.receive_terminal = Some(Err(error));
            vec![Effect::NotifyTerminal]
        }
        Event::WriteEof if !state.send_eof && !state.released => {
            state.send_eof = true;
            vec![Effect::QueueEof]
        }
        Event::WriteEof => vec![],
        Event::SubmitSend if !state.send_eof && !state.released => vec![Effect::AcceptSend],
        Event::SubmitSend => vec![Effect::Reject],
        Event::CancelReceive => vec![],
        Event::Charge { bytes, limit } => match state.used_credit.checked_add(bytes) {
            Some(total) if total <= limit => {
                state.used_credit = total;
                vec![]
            }
            _ => vec![Effect::Reject],
        },
        Event::Consume { bytes } if bytes <= state.used_credit => {
            state.used_credit -= bytes;
            vec![]
        }
        Event::Consume { .. } => vec![Effect::Reject],
        Event::Release if !state.released => {
            state.released = true;
            vec![Effect::ReleaseTransport]
        }
        Event::Release => vec![],
    }
}
