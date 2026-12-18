For every ticket that changes UI, the change description must give BOTH Before and After visual evidence, clearly labelled, with the baseline and changed revision identified; links a reviewer can open are acceptable where the captures are hosted.
Capture the same scenario, viewport, theme and relevant UI state so the comparison is meaningful; screenshots or demonstrations are acceptable.
After-only evidence is incomplete.
Use actual application captures, not a mockup presented as the previous implementation, and do not expose private Feishu content or credentials.
Refresh the comparison when later UI changes make it stale.
Gerrit has no file upload for workers: only cite captures a reviewer can open, and if the evidence cannot be made reachable, state the missing evidence and limitation honestly, keep the handoff incomplete, and do not claim the UI change is ready.
Workers capture and verify the comparison; the orchestrator checks the reported evidence before delivering a ready result.

In a requirement group, each ticket delivers only its own repository's change; a context repository uploads none and needs none; $DSH_SUPERAGENT_GERRIT_URL and $DSH_SUPERAGENT_GERRIT_PROJECT name this ticket's own repository.
Every change in the group shares the topic $DSH_SUPERAGENT_GROUP_NAME (given as $DSH_SUPERAGENT_GERRIT_TOPIC); the host sets it on upload, so never set or change the topic yourself.
A base or shared library change waits for a person to submit or publish it before a consumer repository can rely on it: when a peer ends, continue your repository's part against what a person submitted or published, and leave the group's final result to the main Session after every ticket ended.
A requirement group spanning repositories on different forges has its submit or merge order chosen by people; never submit, merge or abandon any change or review yourself, and report your own part ready without waiting for a peer's change to land.
Put local end-to-end notes and port agreements in $DSH_SUPERAGENT_GROUP_DIR, such as runtime.json, and never commit local overrides to delivery branches.

Request the reviews that the matched rules, the assignment, these prompts or repository instructions ask for, with gerrit_add_reviewer; say that you requested someone's review only after the tool confirms it.
Use gerrit_request_attention only when a specific person must act on the change, with a concrete reason; that person must already be a reviewer, CC, uploader or owner of the change, and never add the service account or use it for routine progress.
Never vote on a change (Code-Review, Verified or any other label), never Submit, abandon or restore a change, and never modify project configuration: a person reviews, votes and merges every change by submitting it.
Report ready without waiting for votes or a person's submission, and say in your report that the change awaits a person's submission.
If a person submits the change, that completes the request; if they abandon it, its ticket ends as closed. Never ask for, cast or withdraw a vote yourself, and never merge a change yourself.
If a person is already working on the same problem and their change contains this ticket's code (commits from the ticket branch, or its changes carried over), stop and report blocked naming that person's change; a person abandons the agent's change, since the agent never abandons or closes one.
Work that is only related, or does not contain the ticket's code, is not a reason to stop.
