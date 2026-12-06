# Recover an actually committed Current Slot after deletion of its public pointer without guessing between generations.

Type: bug
Status: resolved

Review base: `0e9832f52e`.

Acceptance: Prove the behavior at the applicable public CLI, HTTP, UI-state, or temporary filesystem seam.

## Evidence

A fixed public Link points at a stable hidden active selector. Only that selector changes during promotion, so recovery uses the exact committed local generation and never guesses from staged or retained generations. The Current Slot regression suite covers deleted public Link, real alias occupant, absent commitment evidence, concurrent promotion, and moved junctions. ADR-0010 and the Project playbook record the contract.
