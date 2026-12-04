# OL-3C Technical compatibility preparation

Status: repository-only candidate. Deployment, activation and hosted authorization remain on HOLD.
Base: `a83e43efa14ad40870b1ff165236668784e597a8`.

## Reachable source and exact dependencies

`index.html` mounts `js/app.js?v=6`. The app imports the Study, quiz, SRS, Songs, Speak, Course, Writing, Settings and other modules; all regular online database operations reach `js/supabase.js`. The optional existing Song-review SDK client in `js/song-review-sync.js` now also supplies the Auth session to that REST wrapper. `audit.html` is a separate module entrypoint and uses the same verified wrapper after an explicit Load action. No second Auth client is created inside the wrapper.

| Exact object or route | Reachable use | Candidate transport |
| --- | --- | --- |
| `burmese_app_words` | Study, quiz, Songs lookup, hubs, audit; SELECT and existing filler correction PATCH | Verified REST |
| `burmese_app_categories`, `burmese_app_consonants`, `burmese_app_anchor_words` | Lesson/category/anchor/writing reads | Verified REST |
| `burmese_app_sentences`, `burmese_app_word_sentences` | Sentence reads and existing word/sentence link/rating insert/update/delete | Verified REST |
| `burmese_app_user_state` | Regular Study/SRS SELECT, INSERT, PATCH using original row IDs | Verified REST; a read/update retains one logical lease |
| `burmese_app_progress_events` | Progress-event reads and telemetry INSERT from Study, quiz, SRS, Writing and Course | Verified REST |
| `speak_log` | Speak answer INSERT; app hydration and Stats SELECT | Verified REST |
| `burmese_app_song_review_state` | Known-account song queue download | Verified SDK and logical lease |
| `burmese_merge_song_reviews` | Existing song queue merge RPC with `p_rows` | Verified SDK and same logical lease; existing SQL derives `auth.uid()` |
| `/rest/v1/burmese_app_words` anonymous download | Separate offline edition's explicit vocabulary-pack download | Existing route unchanged; public-content approval remains HOLD |
| `/storage/v1/object/public/audio/` | `js/app-audio.js`, Settings audio download, root `sw.js` | Existing public recording route/cache unchanged; public-content approval remains HOLD |

The root `sw.js` is the registered worker. `js/sw.js`, archived numbered/`#Storage` copies and old UI variants are not the current app's mount path and were not activated. Existing unavailable Course helper calls (such as `getUnitWords`) are pre-existing optional/fallback paths; this task does not invent missing database objects. No General_apps integration was changed.

This inventory describes source references, not the hosted schema, grants, foreign keys, views or sequences. Private identities and public-content classifications remain distinct owner decisions.

## Prepared behavior

The app retains its existing SDK version 2.57.0, Google Auth/PKCE and project-specific session storage. A small validation-only package/lockfile pins that same SDK for offline tests. The raw REST adapter is copied exactly from the consolidated OL-3C candidate. The SDK guard is shared with the Japanese/Chinese candidates and is tested with actual 2.57.0 builders.

Both transports require a current confirmed non-anonymous Technical user verified by `getUser(token)`; cached sessions and a public API key alone do not authorize data requests. The REST wrapper exposes an exact resource/method allowlist. SDK builders capture the generation before asynchronous bearer selection, and song sync uses the original explicit logical lease across table/RPC calls. Study/quiz log-plus-rating and SRS update-plus-log operations also keep one lease. Requests keep existing row IDs and payload contracts; no `user_id` is guessed or injected into legacy Study/SRS/Speak rows.

Account changes and ambiguous session checks hide the original content container and make it inert, while keeping its tab objects, drawings, notes and DOM drafts in memory. Settings uses a separate container during a hold, so a late child render cannot replace account controls with old data. Modal presentation is hidden without destroying drafts. A different user cannot reuse a tab already bound to another verified user; it needs a fresh tab or a return to the original account. Failed verification/401/403 also holds previously visible data without requiring an Auth event. Sign-out closes presentation before remote acknowledgement.

Mutation replies must contain the requested representation; empty INSERT/PATCH acknowledgements remain unconfirmed. Full Study/quiz/SRS operations also retain their original input and the stages already acknowledged, so a later failure cannot cause a first-stage log to be silently resent. An unresolved operation blocks another send for the same item. Uncertain REST writes are sent once, retained in an in-memory map with exact original UID, payload and operation ID, and shown as awaiting confirmation. There is no automatic replay or reassignment. The base had no durable regular Study/SRS REST outbox; those newly retained attempts still require the tab to remain open. Study/SRS/quiz selections and local outcomes are retained separately and are not reported as server confirmation.

Song queues keep their existing account partitions, timestamp merge, tombstones and retry semantics. Unowned legacy queues are held byte-for-byte: first sign-in no longer claims them. Neither automatic upload nor an inferred ownership mapping is permitted. Already owned queues continue to merge under their existing exact owner. Account changes and failed sync cannot replace another account's queue.

The offline edition remains device-only: no SDK initialization, account enrollment, shared progress mutation or cloud import is introduced. Its packs, local ratings, pending flags, song notes and audio remain in their existing stores. The shell adds the local guard modules and moves from v21 to v22; incomplete updates retain the prior complete shell and `burmese-audio-v1`. Existing source/pack/public-audio choices are not reclassified by this change.

## Verification and release holds

Run `npm ci --ignore-scripts --no-audit --no-fund`, `npm run build:offline`, and `npm test`.

The combined local suite passes **102 tests**, and the offline build contains 43 shared shell files. The existing offline, worker-update, backup, navigation, learning and song-merge suites are retained. New tests cover actual 2.57.0 builders and response/count contracts, A→B→A, silent token changes, old-lease RPC construction, exact single mutation dispatch, REST allowlists, unchanged row ownership, whole-operation Study/quiz recording, no-event verification/403 holds, retained pending payloads, unowned song-queue preservation and late-render presentation hiding. The worker test now traverses actual local imports, including `.mjs`, so all added modules must be in the offline shell. Auth and network transport are fixtures; no hosted call is made by these tests.

Activation is blocked on the consolidated server policy/grant/RPC review, exact private-owner approvals for legacy rows, and the separate public-content decision for vocabulary packs and audio. Existing song SQL is source evidence, not proof of its hosted deployment. No production records, Auth users, policies, keys, Storage objects or deployment settings were changed. Current deployed application access is unchanged. The branch disables Vercel Git deployment; a publishing commit must include `[CF-Pages-Skip]`.
