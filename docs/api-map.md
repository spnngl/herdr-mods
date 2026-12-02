# Forge API map

Endpoints the `forge` mod uses, per forge. Before a step uses an item marked
"(verify)", check it against a live instance and update this table.

GitLab projects are addressed by `:id`, the URL-encoded full path
(`group%2Fsub%2Fproj`).

| Need | GitHub | GitLab | Forgejo |
|---|---|---|---|
| Auth header | `Authorization: Bearer t` | `Authorization: Bearer t` | `Authorization: token t` |
| My PRs | GraphQL `search(type:ISSUE)` aliased: `is:open is:pr archived:false` + `author:@me` / `review-requested:@me` / `assignee:@me` / `mentions:@me` | GraphQL `currentUser{authoredMergeRequests, reviewRequestedMergeRequests, assignedMergeRequests}(state:opened)` | `GET /repos/issues/search?type=pulls&state=open&{created,review_requested,assigned,mentioned}=true&limit=50&page=N`, then `GET /repos/{o}/{r}/pulls/{n}` |
| PR for a branch | GraphQL `repository(owner,name){pullRequests(headRefName:, states:OPEN, first:5)}`, aliased per repo | GraphQL `project(fullPath){mergeRequests(sourceBranches:[..], state:opened)}` | `GET /repos/{o}/{r}/pulls/{base}/{head}` (verify), else `GET /repos/{o}/{r}/pulls?state=open` filtered on `head.ref` |
| Review | `reviewDecision` | `approved`, `approvalsLeft`, `detailedMergeStatus` | derived from `GET .../pulls/{n}/reviews` (latest per reviewer) |
| Mergeable | `mergeable`, `mergeStateStatus` | `detailedMergeStatus`, `conflicts` | `mergeable` |
| CI | `statusCheckRollup{state, contexts{CheckRun / StatusContext}}` | `headPipeline{id,status,jobs{nodes{id,name,status,stage}}}` | `GET /repos/{o}/{r}/commits/{sha}/status` (+ Actions runs API (verify)) |
| Merge methods | `repository{mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed}` | project `mergeMethod`, `squashOption` (verify field names) | repo `allow_merge_commits/allow_squash_merge/allow_rebase` |
| Inbox | `GET /notifications` (a classic token with `notifications` or `repo` scope; fine-grained PATs cannot) | GraphQL `currentUser{todos(state:pending)}` | `GET /notifications?status-types=unread&limit=50` |
| Mark read | `PATCH /notifications/threads/{id}` | GraphQL `todoMarkDone(input:{id})` | `PATCH /notifications/threads/{id}` |
| Merge | GraphQL `mergePullRequest(input:{pullRequestId,mergeMethod,expectedHeadOid})` | `PUT /projects/:id/merge_requests/:iid/merge` `{sha, squash, should_remove_source_branch}` | `POST /repos/{o}/{r}/pulls/{n}/merge` `{Do, head_commit_id, delete_branch_after_merge}` |
| Approve | GraphQL `addPullRequestReview(input:{pullRequestId,event:APPROVE})` | `POST .../merge_requests/:iid/approve` | `POST .../pulls/{n}/reviews` `{event:"APPROVED"}` |
| Comment | GraphQL `addComment(input:{subjectId,body})` | `POST .../merge_requests/:iid/notes` | `POST /repos/{o}/{r}/issues/{n}/comments` |
| Re-run | `POST /repos/{o}/{r}/actions/runs/{id}/rerun` / `rerun-failed-jobs`, `POST .../actions/jobs/{id}/rerun` | `POST /projects/:id/pipelines/:pid/retry`, `POST /projects/:id/jobs/:jid/retry` (`/play` for manual) | `unsupported` (verify Actions API) |
| Cancel | `POST .../actions/runs/{id}/cancel` | `POST .../pipelines/:pid/cancel`, `.../jobs/:jid/cancel` | `unsupported` |
| Job log | `GET .../actions/jobs/{id}/logs` → 302 to blob storage | `GET /projects/:id/jobs/:jid/trace` | `browser` |
| Branch CI | GraphQL `repository{ref(qualifiedName){target{...on Commit{statusCheckRollup}}}}`, aliased per repo | GraphQL `project(fullPath){pipelines(ref:, first:1)}` | `GET /repos/{o}/{r}/commits/{ref}/status` |
| PR ref | `refs/pull/N/head` | `refs/merge-requests/N/head` | `refs/pull/N/head` |
| Merged lookup | GraphQL `node(id){...on PullRequest{state}}` | `GET .../merge_requests/:iid` `state` | `GET .../pulls/{n}` `merged` |
