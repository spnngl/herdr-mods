# Forge API map

Endpoints the `forge` mod uses, per forge. Before a step uses an item marked
"(verify)", check it against a live instance and update this table.

GitLab projects are addressed by `:id`, the URL-encoded full path
(`group%2Fsub%2Fproj`).

| Need            | GitHub                                                                                                                                                                                                                                                            | GitLab                                                                                                                                                                                                                      | Forgejo                                                                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth header     | `Authorization: Bearer t`                                                                                                                                                                                                                                         | `Authorization: Bearer t`                                                                                                                                                                                                   | `Authorization: Bearer t` (also `token t`)                                                                                                                                                                |
| My PRs          | GraphQL `search(type:ISSUE, first:50)` ids, one request per role: `is:pr is:open archived:false` + `author:@me` / `review-requested:@me` / `assignee:@me` / `mentions:@me`, with `updatedAt`; then `nodes(ids:)` 10 at a time for PRs not kept (see GitHub notes) | GraphQL `currentUser{authoredMergeRequests / reviewRequestedMergeRequests / assignedMergeRequests(state:opened, first:50)}`, one request per role; mentioned = open MRs of pending `mentioned` / `directly_addressed` todos | `GET /repos/issues/search?type=pulls&state=open&{created,review_requested,assigned,mentioned}=true&limit=50&page=N`, then `GET .../pulls/{n}` + `/reviews`, 10 PRs at once, kept until `updated_at` moves |
| PR for a branch | GraphQL `repository(owner,name){pullRequests(headRefName:, states:OPEN, first:3)}`, one alias per branch, 5 a query                                                                                                                                               | GraphQL `project(fullPath){mergeRequests(sourceBranches:[b], state:opened, first:3)}`, one alias per branch, 5 a query                                                                                                      | `GET /repos/{o}/{r}/pulls?state=open&limit=50` filtered on `head.ref`, once per repo                                                                                                                      |
| Review          | `reviewDecision`                                                                                                                                                                                                                                                  | `reviewers{mergeRequestInteraction{reviewState}}`, `approvedBy` (`approvalsLeft` is EE only)                                                                                                                                | derived from `GET .../pulls/{n}/reviews` (last approve or request changes per reviewer; `REQUEST_REVIEW` entries and `requested_reviewers` mean asked)                                                    |
| Mergeable       | `mergeable`, `mergeStateStatus`                                                                                                                                                                                                                                   | `detailedMergeStatus`, `conflicts`                                                                                                                                                                                          | `mergeable`                                                                                                                                                                                               |
| CI              | list: `statusCheckRollup{state}`; detail: `contexts{CheckRun / StatusContext}`                                                                                                                                                                                    | list: `headPipeline{status path}`; detail: `headPipeline{jobs(retried:false){...}}`                                                                                                                                         | `GET /repos/{o}/{r}/commits/{sha}/status`: statuses only, every job external; kept per sha until settled                                                                                                  |
| Merge methods   | `repository{mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed}`                                                                                                                                                                                            | `project{mergeRequestsFfOnlyEnabled}`, MR `squashReadOnly`, `squashOnMerge`                                                                                                                                                 | base repo `allow_merge_commits/allow_squash_merge/allow_rebase`, `default_merge_style` first                                                                                                              |
| Inbox           | `GET /notifications` (a classic token with `notifications` or `repo` scope; fine-grained PATs cannot)                                                                                                                                                             | GraphQL `currentUser{todos(state:pending)}`                                                                                                                                                                                 | `GET /notifications?status-types=unread&limit=50&page=N`, no reason field                                                                                                                                 |
| Mark read       | `PATCH /notifications/threads/{id}`                                                                                                                                                                                                                               | `POST /todos/:id/mark_as_done`                                                                                                                                                                                              | `PATCH /notifications/threads/{id}?to-status=read`                                                                                                                                                        |
| Merge           | `PUT /repos/{o}/{r}/pulls/{n}/merge` `{merge_method, sha}`, then `DELETE /repos/{o}/{r}/git/refs/heads/{branch}`                                                                                                                                                  | `PUT /projects/:id/merge_requests/:iid/merge` `{sha, squash, should_remove_source_branch}`; `409` when the head moved                                                                                                       | `POST /repos/{o}/{r}/pulls/{n}/merge` `{Do, head_commit_id, delete_branch_after_merge}`                                                                                                                   |
| Approve         | `POST /repos/{o}/{r}/pulls/{n}/reviews` `{event:"APPROVE", commit_id}`                                                                                                                                                                                            | `POST .../merge_requests/:iid/approve` `{sha}`                                                                                                                                                                              | `POST .../pulls/{n}/reviews` `{event:"APPROVED", body:"", commit_id}`                                                                                                                                     |
| Comment         | `POST /repos/{o}/{r}/issues/{n}/comments` `{body}`                                                                                                                                                                                                                | `POST .../merge_requests/:iid/notes` `{body}`                                                                                                                                                                               | `POST /repos/{o}/{r}/issues/{n}/comments`                                                                                                                                                                 |
| Re-run          | `POST /repos/{o}/{r}/actions/runs/{id}/rerun` / `rerun-failed-jobs`, `POST .../actions/jobs/{id}/rerun`                                                                                                                                                           | `POST /projects/:id/pipelines/:pid/retry`, `POST /projects/:id/jobs/:jid/retry` (`/play` for manual)                                                                                                                        | browser: forge sees Forgejo CI as commit statuses only                                                                                                                                                    |
| Cancel          | `POST .../actions/runs/{id}/cancel`                                                                                                                                                                                                                               | `POST .../pipelines/:pid/cancel`                                                                                                                                                                                            | browser                                                                                                                                                                                                   |
| Job log         | `GET .../actions/jobs/{id}/logs` → 302 to blob storage                                                                                                                                                                                                            | `GET /projects/:id/jobs/:jid/trace`, text, no redirect                                                                                                                                                                      | `browser`                                                                                                                                                                                                 |
| Branch CI       | GraphQL `repository{ref(qualifiedName:"refs/heads/b"){target{...on Commit{url statusCheckRollup{state}}}}}`, one alias per branch, 5 a query                                                                                                                      | GraphQL `project(fullPath){repository{commit(ref:b){webUrl latestPipeline(ref:b){status path}}}}`, one alias per branch, 5 a query                                                                                          | `GET /repos/{o}/{r}/commits/{ref}/status`                                                                                                                                                                 |
| PR ref          | `refs/pull/N/head`                                                                                                                                                                                                                                                | `refs/merge-requests/N/head`                                                                                                                                                                                                | `refs/pull/N/head`                                                                                                                                                                                        |
| Merged lookup   | GraphQL `nodes(ids){...on PullRequest{id state}}`, 10 a query                                                                                                                                                                                                     | GraphQL `project(fullPath){mergeRequest(iid){state}}`, one alias per MR, 5 a query                                                                                                                                          | `GET /repos/{o}/{r}/pulls/{n}` `state`, `merged`, 10 at once                                                                                                                                              |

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
- The search also returns `updatedAt`, so a poll rereads only the PRs that
  may have changed. A push, review or comment moves `updatedAt`; CI and
  mergeability do not. A PR is read again when `updatedAt` moved, its
  rollup is `PENDING` or `EXPECTED`, `mergeable` is `UNKNOWN` (GitHub
  computes it lazily), it has no CI status and was updated in the last 10
  minutes, or it was read over 10 minutes ago.
- Conditional requests (ETag, `If-Modified-Since`, `X-Poll-Interval` on
  notifications) need response headers, which Herdr `fetch` does not return
  (`docs/platform.md`, Wishes).
- `mergeStateStatus` needs no preview header.
- Every request needs a `User-Agent`; Herdr `fetch` sends none.
- GitHub Enterprise: REST at `https://<host>/api/v3`, GraphQL at
  `https://<host>/api/graphql`.
- Branch queries (`pullRequests(headRefName:)`, `ref(qualifiedName:)`) go
  one alias per branch, 5 a query, in parallel. A missing repo answers a
  `NOT_FOUND` error beside `null`; we read that as "nothing there".
- The detail is one `node(id:)` query: body, the last 50 comments, reviews
  and review threads, and the head commit checks (`checkSuites(first: 50)`,
  `checkRuns(first: 100)`, `status.contexts`). About 1 s however
  many run at once, 3 to 30 KB, and 1 point of the 5,000 an hour. A branch row asks the same checks of `ref(qualifiedName:).target`.
- The Actions tab reads `checkSuites(first: 50) { workflowRun }` of each
  head, without `checkRuns`: 27 PRs take 1.8 s and cost 1 point, where 20 PRs
  with one check run each took 4.7 s and cost 10.
- A run can fail with no job at all: GitHub fails one that nothing started
  30 days after it was created (seen on spnngl/images#356). Counting the jobs
  to tell takes the query from 1.7 s to 5.4 s, so forge gives no time for a
  run that took a day or more.
- Past runs of a workflow: `node(id:) { ... on Workflow { runs(first: 50) } }`.
  Only successful first attempts are used: a failure ends early, and a re-run
  keeps the `createdAt` of its first attempt.
- `startedAt` is set on a job still queued, and on one canceled or skipped
  before it had a runner: read it with `status` and `conclusion`.
- What a merge needs is in two places, and forge adds them up:
  `baseRef.refUpdateRule` (classic protection) and `baseRef.rules`
  (rulesets). GitHub cuts a long check name there and ends it with `...`.
- A required check nobody reported may still come: a job that `needs` others
  is created only once they end.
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
- Diff size (`additions deletions changedFiles`) is read with the list: about
  18 ms more per PR.
- Auto-merge, updating the branch and draft or ready go over GraphQL.
  `viewerCanEnableAutoMerge`, `viewerCanDisableAutoMerge`,
  `viewerCanUpdateBranch` and `viewerCanUpdate` in the detail say which ones
  to offer. Names and inputs checked against the live schema; none sent to
  github.com yet, only to a fake server.
- The other writes go over REST: one request each, and a refusal says why. A
  refusal answers `{message, errors}`; `message` alone is often only the status text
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

- `diffStatsSummary` adds about 0.3 s to a list of 20 MRs (0.75 s without).
- GraphQL is at `https://<host>/api/graphql`, beside REST `/api/v4`.
- The schema introspection lists Enterprise fields that CE refuses at query
  time (`Field 'approvalsLeft' doesn't exist on type 'MergeRequest'`). Use
  only fields CE serves: `approvedBy`, reviewer `reviewState`,
  `detailedMergeStatus`.
- GitLab scores each query and refuses one over 300. One role list of 50 MRs
  with the list fields scores about 67, five branch lookups about 210: hence
  one request per role and five projects a query.
- What a merge needs is on the project: `onlyAllowMergeIfPipelineSucceeds`
  and `onlyAllowMergeIfAllDiscussionsAreResolved`.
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
- Paths (`headPipeline.path`, `webPath`) start at the server root, with the
  site's sub-path if it has one: prefix only scheme and host.
- A job trace is served by the API itself. Each line starts with
  `<time> 00O ` (`E` for stderr, `+` instead of the space when it goes on
  from the line before); `section_start:<time>:<name>\r` opens a section,
  its header follows; `\r` rewrites a line, as a terminal shows it.
- Jobs of kind `BRIDGE` trigger another pipeline and have no trace. That
  pipeline is in `downstream`, may run in another project, and its
  `sourceJob` is the bridge.
- A status another tool set (Renovate's `stability-days`) is listed among the
  jobs, as `gid://gitlab/GenericCommitStatus/<id>`: its trace answers 404.
- A passed pipeline can hold manual jobs, the optional ones: only the
  pipeline's own status tells. One with the status `MANUAL` waits for you, and
  the jobs behind are `CREATED`, not waiting for a runner.
- Pipelines have no workflow: forge tells them apart by project, `source` and
  schedule or `sourceJob`, and names them by the schedule's description, that
  job, the pipeline's `name` (`workflow:name`), else `Pipeline`.
- A branch's head commit can hold many pipelines: each schedule adds its own.
  `latestPipeline` is any of them, so forge reads the last 10 and keeps the
  latest of each kind.
- `finishedAt` moves when a manual job is started later, hours after the rest:
  a 27 s pipeline read 53 min. `duration` leaves those gaps out, so past
  pipelines are timed by `duration + queuedDuration`.
- With `downstream(first: 5)`, one MR's pipelines score about 53 and a
  branch's 10 about 65: four heads a query stay under the limit of 300. 29 MRs
  and 4 branches take 0.6 s, 50 past pipelines 0.4 s (GitLab CE 19.7).

## Forgejo notes

Measured on Forgejo 16.0 (`16.0.7+gitea-1.22.0`) in Docker, 2026-12-03.
Forge does not probe `GET /version`; it reads missing merge options as
allowed and a missing `draft` or `dismissed` as false, for older servers.

- The issue search finds PRs (`type=pulls`) but says little of them: no
  head, CI, review or merge state. Each PR found costs its pull, its reviews
  and its head commit statuses. Forge keeps them: a PR is read again when its
  `updated_at` moves (push, review, review request, comment); statuses while
  pending, or while empty and the PR is under 10 min old (CI posts after the
  push); everything after 10 min. An unchanged account polls only the
  searches and the inbox.
- Posting a commit status does not move the PR's `updated_at`. Neither
  does a second review by the same reviewer (approve, then request
  changes): forge sees it within 10 min, or at the next comment or push.
- The combined status of a ref that does not exist answers `200` with
  `sha: ""` and `statuses: null`; a missing repo answers `404`.
- A status says `status`, not `state`. Forgejo Actions reports `pending`
  while queued and running alike, and names contexts `workflow / job`.
- The combined status is paged (`limit`), and its `state` sums only the
  page: forge asks for 50 contexts.
- `mergeable` is `false` for every draft, and for a moment after a push
  while Forgejo checks the new head: forge shows a draft as blocked, and
  reads a young unmergeable PR again instead of keeping it.
- Only a repo admin can read branch protection, so forge cannot name what
  blocks a PR beyond its review, draft and conflicts.
- Notifications have no reason; forge shows the subject type (`pull`,
  `issue`).
- Reviews: `REQUEST_REVIEW` entries stand for asked reviewers; `COMMENT`
  reviews with an empty body hold only line comments, read from
  `/reviews/{id}/comments` (`path`, `position`, `original_position`,
  `resolver`).
- A refusal answers `{message, url}`: `409 head out of date` when the head
  moved, `422 approve your own pull is not allowed`. Other refusals, such as
  a merge conflict, may also answer `409`.
- `Authorization: Bearer` works as well as `token`.
- Codeberg (`17.0.0+gitea-1.22.0`, 2026-12-03) answers each issue search in
  7 to 12 s, under Herdr's 30 s fetch limit; the four run at once, so a
  first listing takes about 13 s. Notifications answer in 0.2 s.
