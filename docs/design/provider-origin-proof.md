> Design document, not a user guide. It records how a part of the hub was designed and may describe things that are not built or that changed.  For using the hub, see the [guide](../guide.md).

# Proving a reply came from the provider

Design note. Status: **scoped NO_GO** for cryptographic provider-origin proof; an
honest-local custody standard is what the hub can offer today. Companion to pinned sends (
see the README's "Pinned sends").

## The question

A study wants a GO verdict from an independent reviewer model, and wants to show afterwards that
the provider produced that verdict: not the orchestrator, and not anyone else running as the same
OS user. The evidence on hand is the provider's session log (Codex JSONL under `~/.codex/`, Claude
Code JSONL under `~/.claude/`) and the hub's own records (`<stateDir>/agents.json`,
`<stateDir>/<agent_id>/turn-N.json`, and now `<stateDir>/claims/`). Every one of these is a file
the same user can write. A review of an earlier proposal showed that matching JSONL and hub markers
can simply be written by hand. Self-hashes and path prefixes don't help, because whoever writes
the file also writes the hash.

## What would count

Evidence that a same-user author cannot produce needs a trust root outside that user's control,
binding together:

- the exact prompt and reply (and tool-call events) of the turn,
- a unique session, turn index and model identity,
- surviving hub restarts, and
- verifiable by a third party without trusting the author.

## Where it could come from

| Candidate | Trust root | Binds prompt/reply? | Same-user forgeable? | Verdict |
|---|---|---|---|---|
| Provider-signed receipts over ACP | Provider | — | — | **Not available.** ACP has no receipt or attestation message. `claude-agent-acp` discards `signature_delta` stream events; `codex-acp` forwards no encrypted or signed reasoning content. Nothing signed reaches the hub. |
| Model-API reasoning tokens (Anthropic thinking `signature`, OpenAI `reasoning.encrypted_content`) | Provider | Thinking/reasoning only, not prompt or reply | Not forgeable, but not verifiable either: these are opaque blobs checked only by the vendor when sent back in a later API request | **No.** No public verification key. "Verifying" one means an API call, which means API-key billing, and the result still says nothing about the reply text. Neither vendor documents them as attestations. |
| Provider-side history (ChatGPT / claude.ai account) | Provider | Yes, if the session were stored there | No | **Not available** for local CLI sessions: Codex CLI and Claude Code keep their sessions on local disk, not in a history the account can export. |
| Hub records + claims ledger | Local user | Yes | **Yes** | Custody only (below). |
| Hub run as a separate OS user (service account), state and provider session dirs `0700`, clients talking to it over a socket | That service account (and root) | Yes, if it writes the turn record itself | Not by the GO author, unless they can act as that user or root | **Feasible, owner-gated.** Changes how the shared hub is deployed. |
| External append-only witness (hub posts `sha256(session, turn, prompt, reply, model)` at turn end to a sink the author cannot rewrite) | The sink | Through the hash | Only if the sink accepts entries from the service account alone; if the author's credentials can post, they can post forgeries in real time | **Strengthens the service-account option; adds nothing without it.** A timestamp proves when, not who. |

## Conclusion

- **Cryptographic provider-origin proof: NO_GO.** Neither vendor's subscription transport exposes a
  receipt verifiable without the vendor, and ACP has nowhere to carry one. Nothing the hub can
  build closes this gap; only the vendors can. Records must not claim
  `independent_origin_verified: true` on the basis of local files.
- **Honest-local-operator custody: available now.** With pinned sends, the hub writes
  down which session was sent which turn, refuses any turn that doesn't match, and keeps any turn
  with an unknown outcome blocked. That stops accidental misordering and replay between honest
  clients. It does **not** stop a same-user author from fabricating the records, and it should be
  labelled that way (say `origin_custody: "honest-local"`), never "authenticated".
- **Stronger than custody, short of cryptographic proof:** run the reviewer's hub as a separate
  service account that the GO author can't act as, optionally with an external append-only witness
  that only that account can write to. This protects against forgery by the author's own user, but
  not against root or the service account. It changes the deployment of shared infrastructure.

## Authority decision that remains

This can't be settled in code. Someone has to pick one of these:

1. accept honest-local custody as the study's standard and record origin as unverified;
2. authorize a separate-service-account hub (and, optionally, a witness sink) for reviewer turns,
   as its own rollout that leaves the live shared hubs alone; or
3. use a different form of independence, such as a human or externally hosted judge.

Nothing in this note authorizes changing or restarting a running hub, or sending a reviewer packet.
