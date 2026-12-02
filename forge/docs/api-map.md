# Forge API map

Endpoints the `forge` mod uses, per forge. Before a step uses an item marked
"(verify)", check it against a live instance and update this table.

GitLab projects are addressed by `:id`, the URL-encoded full path
(`group%2Fsub%2Fproj`).

| Need            | GitHub                                                                                                                                                                                                      | GitLab                                                                                                                                                                                                                      | Forgejo                                                                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth header     | `Authorization: Bearer t`                                                                                                                                                                                   | `Authorization: Bearer t`                                                                                                                                                                                                   | `Authorization: token t`                                                                                                                                 |
| My PRs          | GraphQL `search(type:ISSUE, first:50)` ids, one request per role: `is:pr is:open archived:false` + `author:@me` / `review-requested:@me` / `assignee:@me` / `mentions:@me`; then `nodes(ids:)` 10 at a time | GraphQL `currentUser{authoredMergeRequests / reviewRequestedMergeRequests / assignedMergeRequests(state:opened, first:50)}`, one request per role; mentioned = open MRs of pending `mentioned` / `directly_addressed` todos | `GET /repos/issues/search?type=pulls&state=open&{created,review_requested,assigned,mentioned}=true&limit=50&page=N`, then `GET /repos/{o}/{r}/pulls/{n}` |
| PR for a branch | GraphQL `repository(owner,name){pullRequests(headRefName:, states:OPEN, first:3)}`, one alias per branch, 5 a query                                                                                         | GraphQL `project(fullPath){mergeRequests(sourceBranches:[b], state:opened, first:3)}`, one alias per branch, 5 a query                                                                                                      | `GET /repos/{o}/{r}/pulls/{base}/{head}` (verify), else `GET /repos/{o}/{r}/pulls?state=open` filtered on `head.ref`                                     |
| Review          | `reviewDecision`                                                                                                                                                                                            | `reviewers{mergeRequestInteraction{reviewState}}`, `approvedBy` (`approvalsLeft` is EE only)                                                                                                                                | derived from `GET .../pulls/{n}/reviews` (latest per reviewer)                                                                                           |
| Mergeable       | `mergeable`, `mergeStateStatus`                                                                                                                                                                             | `detailedMergeStatus`, `conflicts`                                                                                                                                                                                          | `mergeable`                                                                                                                                              |
| CI              | list: `statusCheckRollup{state}`; detail: `contexts{CheckRun / StatusContext}`                                                                                                                              | list: `headPipeline{status path}`; detail: `headPipeline{jobs(retried:false){...}}`                                                                                                                                         | `GET /repos/{o}/{r}/commits/{sha}/status` (+ Actions runs API (verify))                                                                                  |
| Merge methods   | `repository{mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed}`                                                                                                                                      | `project{mergeRequestsFfOnlyEnabled}`, MR `squashReadOnly`, `squashOnMerge`                                                                                                                                                 | repo `allow_merge_commits/allow_squash_merge/allow_rebase`                                                                                               |
| Inbox           | `GET /notifications` (a classic token with `notifications` or `repo` scope; fine-grained PATs cannot)                                                                                                       | GraphQL `currentUser{todos(state:pending)}`                                                                                                                                                                                 | `GET /notifications?status-types=unread&limit=50`                                                                                                        |
| Mark read       | `PATCH /notifications/threads/{id}`                                                                                                                                                                         | `POST /todos/:id/mark_as_done`                                                                                                                                                                                              | `PATCH /notifications/threads/{id}`                                                                                                                      |
| Merge           | `PUT /repos/{o}/{r}/pulls/{n}/merge` `{merge_method, sha}`, then `DELETE /repos/{o}/{r}/git/refs/heads/{branch}`                                                                                            | `PUT /projects/:id/merge_requests/:iid/merge` `{sha, squash, should_remove_source_branch}`; `409` when the head moved                                                                                                       | `POST /repos/{o}/{r}/pulls/{n}/merge` `{Do, head_commit_id, delete_branch_after_merge}`                                                                  |
| Approve         | `POST /repos/{o}/{r}/pulls/{n}/reviews` `{event:"APPROVE", commit_id}`                                                                                                                                      | `POST .../merge_requests/:iid/approve` `{sha}`                                                                                                                                                                              | `POST .../pulls/{n}/reviews` `{event:"APPROVED"}`                                                                                                        |
| Comment         | `POST /repos/{o}/{r}/issues/{n}/comments` `{body}`                                                                                                                                                          | `POST .../merge_requests/:iid/notes` `{body}`                                                                                                                                                                               | `POST /repos/{o}/{r}/issues/{n}/comments`                                                                                                                |
| Re-run          | `POST /repos/{o}/{r}/actions/runs/{id}/rerun` / `rerun-failed-jobs`, `POST .../actions/jobs/{id}/rerun`                                                                                                     | `POST /projects/:id/pipelines/:pid/retry`, `POST /projects/:id/jobs/:jid/retry` (`/play` for manual)                                                                                                                        | `unsupported` (verify Actions API)                                                                                                                       |
| Cancel          | `POST .../actions/runs/{id}/cancel`                                                                                                                                                                         | `POST .../pipelines/:pid/cancel`                                                                                                                                                                                            | `unsupported`                                                                                                                                            |
| Job log         | `GET .../actions/jobs/{id}/logs` → 302 to blob storage                                                                                                                                                      | `GET /projects/:id/jobs/:jid/trace`, text, no redirect                                                                                                                                                                      | `browser`                                                                                                                                                |
| Branch CI       | GraphQL `repository{ref(qualifiedName:"refs/heads/b"){target{...on Commit{url statusCheckRollup{state}}}}}`, one alias per branch, 5 a query                                                                | GraphQL `project(fullPath){repository{commit(ref:b){webUrl latestPipeline(ref:b){status path}}}}`, one alias per branch, 5 a query                                                                                          | `GET /repos/{o}/{r}/commits/{ref}/status`                                                                                                                |
| PR ref          | `refs/pull/N/head`                                                                                                                                                                                          | `refs/merge-requests/N/head`                                                                                                                                                                                                | `refs/pull/N/head`                                                                                                                                       |
| Merged lookup   | GraphQL `node(id){...on PullRequest{state}}`                                                                                                                                                                | `GET .../merge_requests/:iid` `state`                                                                                                                                                                                       | `GET .../pulls/{n}` `merged`                                                                                                                             |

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

## GitLab notes

Measured on a self-hosted GitLab CE 19.6, 2026-12-02.

- GraphQL is at `https://<host>/api/graphql`, beside REST `/api/v4`.
- The schema introspection lists Enterprise fields that CE refuses at query
  time (`Field 'approvalsLeft' doesn't exist on type 'MergeRequest'`). Use
  only fields CE serves: `approvedBy`, reviewer `reviewState`,
  `detailedMergeStatus`.
- GitLab scores each query and refuses one over 300. One role list of 50 MRs
  with the list fields scores about 67, five branch lookups about 210: hence
  one request per role and five projects a query.
- A missing project answers `null` with no error.
- `glab` has no `auth token`; `glab config get token --host <host>` prints
  the token. It works as `Authorization: Bearer`.
- GitLab has no list of MRs that mention you. Forge reads pending
  `mentioned` and `directly_addressed` todos and keeps their MRs still open
  (most such todos point at merged MRs).
- Merge methods are the project's: a fast-forward project only rebases
  (`Rebase`), others make a merge commit; squash is the MR's choice unless
  the project says always or never (`squashReadOnly`). The project's or the
  MR's "delete source branch" may delete the branch when forge does not ask.
- Paths (`headPipeline.path`, `webPath`) are relative to the site.
- A job trace is served by the API itself. Each line starts with
  `<time> 00O ` (`E` for stderr, `+` instead of the space when it goes on
  from the line before); `section_start:<time>:<name>\r` opens a section,
  its header follows; `\r` rewrites a line, as a terminal shows it.
- Jobs of kind `BRIDGE` trigger another pipeline and have no trace.
