import Std

/-!
An abstract model of src/model.rs. Error details are abstracted to `failed`.
This proves properties of this model, not refinement of the Rust implementation.
The executable Trace.lean is used for differential tests against Rust.
-/
namespace WebStream

inductive Terminal where
  | clean | failed
  deriving DecidableEq, Repr

structure State where
  terminal : Option Terminal := none
  sendEof : Bool := false
  released : Bool := false
  usedCredit : Nat := 0
  deriving DecidableEq, Repr

inductive Event where
  | receiveEof | receiveError | writeEof | submitSend | cancelReceive | release
  | charge (bytes limit : Nat)
  | consume (bytes : Nat)
  deriving Repr

inductive Effect where
  | acceptSend | reject | queueEof | notifyTerminal | releaseTransport
  deriving DecidableEq, Repr

def maxCredit : Nat := 2^64 - 1

def step (s : State) (e : Event) : State × List Effect :=
  match e with
  | .receiveEof =>
      if s.terminal.isSome then (s, [])
      else ({ s with terminal := some .clean }, [.notifyTerminal])
  | .receiveError =>
      if s.terminal.isSome then (s, [])
      else ({ s with terminal := some .failed }, [.notifyTerminal])
  | .writeEof =>
      if !s.sendEof && !s.released then ({ s with sendEof := true }, [.queueEof])
      else (s, [])
  | .submitSend =>
      if !s.sendEof && !s.released then (s, [.acceptSend]) else (s, [.reject])
  | .cancelReceive => (s, [])
  | .charge bytes limit =>
      if s.usedCredit + bytes ≤ limit ∧ s.usedCredit + bytes ≤ maxCredit then
        ({ s with usedCredit := s.usedCredit + bytes }, [])
      else (s, [.reject])
  | .consume bytes =>
      if bytes ≤ s.usedCredit then ({ s with usedCredit := s.usedCredit - bytes }, [])
      else (s, [.reject])
  | .release =>
      if s.released then (s, [])
      else ({ s with released := true }, [.releaseTransport])

theorem terminal_preserved (s : State) (e : Event) (t : Terminal)
    (h : s.terminal = some t) : (step s e).1.terminal = some t := by
  cases e <;> simp_all [step] <;> split <;> simp_all

theorem eof_rejects_send (s : State) (h : s.sendEof = true) :
    (step s .submitSend).2 = [.reject] := by
  simp [step, h]

theorem released_rejects_send (s : State) (h : s.released = true) :
    (step s .submitSend).2 = [.reject] := by
  simp [step, h]

theorem receive_eof_preserves_send (s : State) :
    (step s .receiveEof).1.sendEof = s.sendEof := by
  simp [step]; split <;> rfl

theorem cancel_receive_identity (s : State) : step s .cancelReceive = (s, []) := rfl

theorem release_once (s : State) : (step (step s .release).1 .release).2 = [] := by
  simp [step]; split <;> simp_all

theorem write_eof_once (s : State) : (step (step s .writeEof).1 .writeEof).2 = [] := by
  simp [step]; split <;> simp_all

theorem charge_bounded (s : State) (n limit : Nat) (h : s.usedCredit ≤ limit) :
    (step s (.charge n limit)).1.usedCredit ≤ limit := by
  simp [step]; split <;> simp_all

theorem credit_no_overflow (s : State) (e : Event) (h : s.usedCredit ≤ maxCredit) :
    (step s e).1.usedCredit ≤ maxCredit := by
  cases e <;> simp [step] <;> (try split) <;> simp_all <;> omega

theorem overconsume_rejected (s : State) (n : Nat) (h : s.usedCredit < n) :
    step s (.consume n) = (s, [.reject]) := by
  simp [step, Nat.not_le_of_gt h]

def run (s : State) (events : List Event) : State :=
  events.foldl (fun current e => (step current e).1) s

theorem credit_safe_for_all_traces (events : List Event) (s : State)
    (h : s.usedCredit ≤ maxCredit) : (run s events).usedCredit ≤ maxCredit := by
  induction events generalizing s with
  | nil => exact h
  | cons e rest ih => exact ih (step s e).1 (credit_no_overflow s e h)

end WebStream
