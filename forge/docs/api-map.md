# Forge API map

Endpoints the `forge` mod uses, per forge. Before a step uses an item marked
"(verify)", check it against a live instance and update this table.

GitLab projects are addressed by `:id`, the URL-encoded full path
(`group%2Fsub%2Fproj`).

| Need            | GitHub                                                                                                                                                                                                      | GitLab                                                                                                          | Forgejo                                                                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth header     | `Authorization: Bearer t`                                                                                                                                                                                   | `Authorization: Bearer t`                                                                                       | `Authorization: token t`                                                                                                                                 |
| My PRs          | GraphQL `search(type:ISSUE, first:50)` ids, one request per role: `is:pr is:open archived:false` + `author:@me` / `review-requested:@me` / `assignee:@me` / `mentions:@me`; then `nodes(ids:)` 10 at a time | GraphQL `currentUser{authoredMergeRequests, reviewRequestedMergeRequests, assignedMergeRequests}(state:opened)` | `GET /repos/issues/search?type=pulls&state=open&{created,review_requested,assigned,mentioned}=true&limit=50&page=N`, then `GET /repos/{o}/{r}/pulls/{n}` |
| PR for a branch | GraphQL `repository(owner,name){pullRequests(headRefName:, states:OPEN, first:3)}`, one alias per branch, 5 a query                                                                                         | GraphQL `project(fullPath){mergeRequests(sourceBranches:[..], state:opened)}`                                   | `GET /repos/{o}/{r}/pulls/{base}/{head}` (verify), else `GET /repos/{o}/{r}/pulls?state=open` filtered on `head.ref`                                     |
| Review          | `reviewDecision`                                                                                                                                                                                            | `approved`, `approvalsLeft`, `detailedMergeStatus`                                                              | derived from `GET .../pulls/{n}/reviews` (latest per reviewer)                                                                                           |
| Mergeable       | `mergeable`, `mergeStateStatus`                                                                                                                                                                             | `detailedMergeStatus`, `conflicts`                                                                              | `mergeable`                                                                                                                                              |
| CI              | list: `statusCheckRollup{state}`; detail: `contexts{CheckRun / StatusContext}`                                                                                                                              | `headPipeline{id,status,jobs{nodes{id,name,status,stage}}}`                                                     | `GET /repos/{o}/{r}/commits/{sha}/status` (+ Actions runs API (verify))                                                                                  |
| Merge methods   | `repository{mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed}`                                                                                                                                      | project `mergeMethod`, `squashOption` (verify field names)                                                      | repo `allow_merge_commits/allow_squash_merge/allow_rebase`                                                                                               |
| Inbox           | `GET /notifications` (a classic token with `notifications` or `repo` scope; fine-grained PATs cannot)                                                                                                       | GraphQL `currentUser{todos(state:pending)}`                                                                     | `GET /notifications?status-types=unread&limit=50`                                                                                                        |
| Mark read       | `PATCH /notifications/threads/{id}`                                                                                                                                                                         | GraphQL `todoMarkDone(input:{id})`                                                                              | `PATCH /notifications/threads/{id}`                                                                                                                      |
| Merge           | `PUT /repos/{o}/{r}/pulls/{n}/merge` `{merge_method, sha}`, then `DELETE /repos/{o}/{r}/git/refs/heads/{branch}`                                                                                            | `PUT /projects/:id/merge_requests/:iid/merge` `{sha, squash, should_remove_source_branch}`                      | `POST /repos/{o}/{r}/pulls/{n}/merge` `{Do, head_commit_id, delete_branch_after_merge}`                                                                  |
| Approve         | `POST /repos/{o}/{r}/pulls/{n}/reviews` `{event:"APPROVE", commit_id}`                                                                                                                                      | `POST .../merge_requests/:iid/approve`                                                                          | `POST .../pulls/{n}/reviews` `{event:"APPROVED"}`                                                                                                        |
| Comment         | `POST /repos/{o}/{r}/issues/{n}/comments` `{body}`                                                                                                                                                          | `POST .../merge_requests/:iid/notes`                                                                            | `POST /repos/{o}/{r}/issues/{n}/comments`                                                                                                                |
| Re-run          | `POST /repos/{o}/{r}/actions/runs/{id}/rerun` / `rerun-failed-jobs`, `POST .../actions/jobs/{id}/rerun`                                                                                                     | `POST /projects/:id/pipelines/:pid/retry`, `POST /projects/:id/jobs/:jid/retry` (`/play` for manual)            | `unsupported` (verify Actions API)                                                                                                                       |
| Cancel          | `POST .../actions/runs/{id}/cancel`                                                                                                                                                                         | `POST .../pipelines/:pid/cancel`, `.../jobs/:jid/cancel`                                                        | `unsupported`                                                                                                                                            |
| Job log         | `GET .../actions/jobs/{id}/logs` → 302 to blob storage                                                                                                                                                      | `GET /projects/:id/jobs/:jid/trace`                                                                             | `browser`                                                                                                                                                |
| Branch CI       | GraphQL `repository{ref(qualifiedName:"refs/heads/b"){target{...on Commit{url statusCheckRollup{state}}}}}`, one alias per branch, 5 a query                                                                | GraphQL `project(fullPath){pipelines(ref:, first:1)}`                                                           | `GET /repos/{o}/{r}/commits/{ref}/status`                                                                                                                |
| PR ref          | `refs/pull/N/head`                                                                                                                                                                                          | `refs/merge-requests/N/head`                                                                                    | `refs/pull/N/head`                                                                                                                                       |
| Merged lookup   | GraphQL `node(id){...on PullRequest{state}}`                                                                                                                                                                | `GET .../merge_requests/:iid` `state`                                                                           | `GET .../pulls/{n}` `merged`                                                                                                                             |

## GitHub notes

Measured on github.com, 2026-12-02, with about 30 open PRs.

- GitHub stops a GraphQL query at 10 s and answers `502 Bad Gateway` (an
  HTML page). A bare `@me` search takes about 3 s; each PR field adds cost:
  `mergeable`/`mergeStateStatus` about 3 s for 21 PRs, `reviewDecision` and
  repository fields about 2 s. Four aliased searches in one query, or one
  search with `statusCheckRollup.contexts(first:100)`, hit the 10 s cut.
- So the list searches ids only, one request per role, in parallel, then
  fetches `nodes(ids:)` 10 at a time (about 3.7 s per chunk), also in
  parallel. CI jobs come with the detail, for one PR.
- `mergeStateStatus` needs no preview header.
- Every request needs a `User-Agent`; Herdr `fetch` sends none.
- GitHub Enterprise: REST at `https://<host>/api/v3`, GraphQL at
  `https://<host>/api/graphql`.
- Branch queries (`pullRequests(headRefName:)`, `ref(qualifiedName:)`) go
  one alias per branch, 5 a query, in parallel. A missing repo answers a
  `NOT_FOUND` error beside `null`; we read that as "nothing there".
- The detail is one `node(id:)` query: body, the last 50 comments, reviews
  and review threads, and the head commit checks (`checkSuites(first: 50)`,
  `checkRuns(first: 100)`, `status.contexts`). About 1 s, 3 to 30 KB. A
  branch row asks the same checks of `ref(qualifiedName:).target`.
- A workflow re-run, or another event, adds a check suite with the same
  workflow and job names; keep the job with the highest `databaseId`.
  Suites without a `workflowRun` belong to other apps (Netlify, Advanced
  Security, ...): their logs are not ours to read.
- A job log answers `302` to a signed blob storage URL. Herdr refuses to
  follow it with the token (`cross-origin redirect from <api> to <blob>
  refused because the request carries Authorization`); the URL is in the
  error, and it needs no token. A failed job log is about 1 MB and 6000
  lines; the error is in the last 100. Each line starts with an ISO
  timestamp, the first with a byte order mark; `##[group]`, `##[endgroup]`,
  `##[error]`, `##[warning]` mark lines.
- Writes go over REST: one request each, and a refusal says why. A refusal
  answers `{message, errors}`; `message` alone is often only the status text
  (`Unprocessable Entity`), `errors` holds the reason (`Review Can not approve
  your own pull request`).
- Merge with `sha` answers `409 Head branch was modified` when the head moved,
  but `405 Pull Request is not mergeable` while GitHub is still computing
  mergeability after a push. Conflicts answer `405 Pull Request has merge
  conflicts`.
- Deleting the head branch is a second request; `422 Reference does not
  exist` means it is gone already.
- Re-running the failed jobs of a cancelled run works: it reruns the
  cancelled jobs too.
- A fork's PR head is fetchable from the base repo as `refs/pull/N/head`,
  read-only. A proxy failure (`502 Bad Gateway` after the 10 s cut) answers
  nginx HTML: forge shows its `<title>`.
