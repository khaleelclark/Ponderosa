# Guarded Job Radar submission

The operator approves one reviewed Ashby packet with **Approve & Submit**. The dedicated Application Agent resumes in its existing disposable hosted browser. Job Radar owns approval, the durable attempt, Ashby evidence interpretation, and Tracker recording. Ponderosa provides an opt-in host-only browser operation using existing authorization, serialization, driver, and managed artifacts. Generic browser and operator input paths remain supported.

## Authority and mutation

An authenticated Job Radar request binds the owner, hosted session and control authority, active frame and document, canonical posting URL and stable identity, exact form and approved destinations, approved revision and digest, field and artifact bindings, and attempt ID. Agent instructions cannot mint the authority.

The driver resolves controls in the bound document and revalidates posting, form and destination before any potentially transmitting action, including fill and file assignment. A replaced form can invalidate the guard within the same document. At final submit, verify normalized values and managed artifact digests. All transmission, including separate uploads, must use an approved destination. Fail closed on document or form replacement, control transfer, destination drift or unsupported flows.

## Durable dispatch and evidence

Job Radar durably claims the exact approved attempt. Ponderosa durably consumes the scoped attempt before dispatch, including under concurrent callbacks and service restart. A crash or lost response after dispatch leaves the attempt uncertain and held for reconciliation. Automatic replay and Tracker writes are disallowed for uncertain attempts. Once verified acceptance is durably saved, Tracker recovery runs independently of employer dispatch.

Return bounded, sanitized driver evidence tied to the exact action and posting. Job Radar qualifies and interprets Ashby's acceptance signal through its trusted nativeApplication adapter. A generic success string or HTTP status alone is insufficient. Keep internal evidence IDs distinct from actually observed employer receipt IDs. Keep credentials, field values, uploaded contents and raw traffic out of logs and returned evidence.

## Acceptance

- An approved disposable local packet creates one application with the exact values and artifact hashes, plus a trusted acceptance observation. Uploads may use separate requests. Missing approval and wrong owner, posting or destination, stale document and replaced form produce zero unauthorized transmissions and zero application creations. Wrong values or substituted artifacts block final submit.
- Verify the guards at the driver boundary for navigation, same-URL reload, same-document replacement and control transfer using ordinary defensive checks with inert fixtures. Concurrent callbacks and a lost response followed by service restart and callback replay yield at most one action. Uncertain attempts produce zero Tracker calls.
- The isolated approval-to-Tracker lifecycle records the exact accepted application once, including Tracker recovery for a saved receipt. Keep live Ashby submission disabled until the form mapping and exact acceptance signal are qualified. A real employer action requires explicit approval of its exact packet. Live Tracker recording requires separately authorized receipt-scoped authority.
- Deploy only to Pine Dev on port 10443, based on deployed 7286349. Verify the installed revision, readiness, and one disposable guarded submission.
