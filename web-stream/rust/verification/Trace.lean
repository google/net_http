import Lifecycle
open WebStream

def readEvent (line : String) : Option Event := do
  match line.trimAscii.toString.splitOn " " with
  | ["eof"] => some .receiveEof
  | ["error"] => some .receiveError
  | ["write_eof"] => some .writeEof
  | ["send"] => some .submitSend
  | ["cancel"] => some .cancelReceive
  | ["release"] => some .release
  | ["charge", n, limit] => some (.charge (← n.toNat?) (← limit.toNat?))
  | ["consume", n] => some (.consume (← n.toNat?))
  | _ => none

def renderEffect : Effect → String
  | .acceptSend => "accept"
  | .reject => "reject"
  | .queueEof => "eof"
  | .notifyTerminal => "terminal"
  | .releaseTransport => "release"

def main : IO Unit := do
  let input ← IO.getStdin
  let output ← IO.getStdout
  let mut state : State := {}
  repeat
    let line ← input.getLine
    if line.isEmpty then break
    let some event := readEvent line | throw (IO.userError "invalid trace event")
    let (next, effects) := step state event
    state := next
    let terminal := match state.terminal with
      | none => "open"
      | some .clean => "clean"
      | some .failed => "failed"
    output.putStrLn s!"{terminal} {state.sendEof} {state.released} {state.usedCredit} {String.intercalate "," (effects.map renderEffect)}"
