# Site deploy

`scripts/site-deploy.sh` publishes a static site as an immutable release and can roll it back. Run it from a site repository that has a `.deploy-env` (see `.deploy-env.example`). The keys are `SITE`, `SITE_HOST`, `SITE_ROOT`, `SITE_KEEP`, `SITE_LIVE_URL` and `SITE_EXCLUDES`. A `_headers` or `_redirects` file at the root of the upload is Cloudflare's configuration and never goes to the web server.

```bash
scripts/site-deploy.sh deploy dist      # --dry-run to preview
scripts/site-deploy.sh list             # releases, newest first, current marked
scripts/site-deploy.sh rollback         # to the newest older release that finished a successful deploy
scripts/site-deploy.sh rollback <id>    # to a named release
```

## Layout on the host

```
<SITE_ROOT>/<site>/releases/<UTC-stamp>-<gitsha>/   immutable, one per deploy
<SITE_ROOT>/<site>/current -> releases/<id>          relative symlink
<SITE_ROOT>/<site>/verified/<id>                     empty marker, outside the served release
```

The web server serves `current` read-only.

## What a deploy does

1. Uploads to `releases/<id>.partial`. Unchanged files are hard-linked from the current release.
2. Refuses an empty release, or one without `index.html`. `SITE_NO_INDEX=1` overrides the second.
3. Renames the upload into place and switches `current` with a rename. The web server isn't restarted.
4. Keeps the newest `SITE_KEEP` releases, and the release that was current before the deploy, so up to `SITE_KEEP`+1 stay on disk
5. Compares the live site's `index.html` with the uploaded one byte for byte. If they differ, it switches `current` back and exits non-zero. If they match, it writes a marker, `<site>/verified/<id>`, outside the served release. A deploy with no live check to run (no live URL) is marked too.

`rollback` with no id steps back to the newest older release that has a marker. A failed deploy is kept and has none, so it is skipped. With no marked older release it refuses and says so. Any rollback, with an id or without, marks the release it lands on and removes the marker of every release newer than it, in one remote step. So the current release always has a marker, and a no-id rollback after a later deploy lands on what was live before that deploy, never on a release that was stepped back from. It never guesses. The first deploy to a site with no `verified/` directory also marks the release that was current before it, since it was live and serving. Use `rollback <id>` with an id from `list` for anything else. `rollback <id>` switches to any release. Prune removes a pruned release's marker.

`rollback <id>`, `list` and `prune` refuse when the helper's own clone isn't the merged tip of its repository, as `deploy` does. `rollback` with no id, the automatic recovery path, switches first, then prints the same finding as a warning, so a slow or failed fetch or a later merge never delays taking a bad release off.

`scripts/test-site-deploy.sh` runs all of this against a temporary directory.

## The merged-tip guard

Before it reads `.deploy-env` or uploads anything, `deploy` checks the site repository it runs in. It refuses when:

- `HEAD` isn't exactly the default branch of `origin` after a quiet fetch. The message gives both short SHAs and the fix: `git pull --ff-only`, or merge the pull request first. A failed fetch refuses too. Each call to origin (the `ls-remote` and the fetch, for the site and for the helper's own clone) gets 3 attempts of at most 60 seconds each (`MERGED_TIP_GIT_TRIES`, `MERGED_TIP_GIT_BOUND`, with `MERGED_TIP_GIT_PAUSE` seconds between them). Each failed attempt is logged, and the refusal quotes git's own error. The rollback with no id makes one 20-second attempt per call (`SITE_DEPLOY_WARN_GIT_TIMEOUT`).
- A tracked file has uncommitted changes. Untracked files are left to the publish-set checks.
- The helper's own clone isn't the merged tip of its repository. The message gives the `git pull --ff-only` fix.
- The directory being uploaded holds a `.claude` path or a `.git` file or directory at any depth. The paths are named. This refusal has no override.

Then it checks the build. The upload's `.build-sha` must match `HEAD` and must not end in `-dirty`. A site marked `"buildStamp": true` in `fleet.json` must also have one. A stale `dist/` is refused with the SHA it was built from. Rebuild and deploy again. No override reaches this check.

Emergency override of the tip, uncommitted-change and helper-clone refusals: `DEPLOY_ALLOW_UNMERGED=1 DEPLOY_REASON="why"`. The reason is required. The deploy prints a warning with the commit SHA and the reason, then goes on.

The live check compares the live site with the local build. It doesn't read `origin`, so a stale clone would pass it without this guard. Test it with `scripts/test-site-deploy-guard.sh`, which runs the guard against real temporary git repositories with a bare origin.

## A site with a Cloudflare Worker

A `"worker"` key in the site's `fleet.json` row sends every deploy to the web server (nginx) and then to a Cloudflare Worker that holds the same release as static files. No row has one yet, and a site without it never touches Cloudflare. The Worker's name is the site's with dashes for dots.

```json
"worker": { "allow": ["/*/spec.json"], "exclude": ["/audio/big.mp3"] }
```

`{}` is enough. `allow` lifts the upload guard for a named file. `exclude` keeps a path off the Worker. `/work` is always kept off it. `"hidden": true` says the site is meant to stay out of search (see "Headers a site must send").

```bash
scripts/site-deploy.sh worker-preview dist      # a second Worker, noindex; prints its address (it names the account: keep it private)
scripts/site-deploy.sh worker-preview-delete
scripts/site-deploy.sh route-on                 # the Worker serves the domain
scripts/site-deploy.sh route-off                # the way back: nginx serves it again
```

### Which copy is live

One Worker route, `<site>/*`, decides it. Every command that depends on the answer reads the route from Cloudflare at that moment. It is never kept in a file, and a deploy never adds or removes it.

| State | Route on the host | A deploy publishes to | `rollback` and `list` act on | The live check reads |
|---|---|---|---|---|
| No `worker` key | not read | nginx | nginx | the domain |
| Both, nginx live | none | nginx, then the Worker | nginx | the domain, then the Worker's own address |
| Both, Worker live | present | nginx, then the Worker | the Worker | the domain |
| Route unreadable, or not this engine's | unknown | nothing | nothing | nothing |
| Worker upload failed | any | nginx keeps the new release, exit 1 | nothing | the domain |

When the Worker is live and the domain doesn't show the new release, the deploy takes the Worker back to the version before and exits 1. nginx keeps the new release, without a marker.

One record says which releases are good, for both copies: the markers in `verified/`. With the Worker live, a release is marked only once the domain has shown it. `rollback` with no id goes to the newest older release that has a marker, and takes the markers off everything newer. So a release that failed, or that either copy was rolled back from, is never picked. That needs the web server's host. `rollback <id>`, with a release id from `list`, doesn't.

With the Worker live, `rollback` doesn't switch nginx, so the two copies can hold different releases. `route-off` refuses while they do, and names the command that lines nginx up: `SITE_ROLLBACK_NGINX_ONLY=1 scripts/site-deploy.sh rollback <id>`. In an emergency, `SITE_ROUTE_OFF_ANYWAY=1` takes the route off all the same and visitors get what nginx holds.

`route-on` refuses unless the Worker holds the release nginx serves and answers with it on its own address. If the Worker then doesn't answer the domain with that release, it takes the route off again. Both copies can hold the same page, so the engine adds a `_headers` rule that marks what the Worker serves on the domain: `x-site-copy: worker`. While the Worker is live, and at each switch, the check of the domain reads it. A site's own `_headers` can't have a rule for `https://<site>/*`: put those headers under `/*`. Both commands print how many seconds the change took to show from this machine. DNS is never touched.

The Worker doesn't hold `/work` or the `exclude` paths, and its route covers them. So `route-on` also refuses while one of them answers on the domain and has no deeper route of its own, and prints the routes to add, such as `<site>/work/*`. With no Worker named, such a route keeps the path on nginx. For `/work` it can only see whether `/work/` itself answers. `SITE_ROUTE_ON_ANYWAY=1` accepts the 404s.

Run `route-off` before taking the `worker` key out of a row. Without the key the route is never read, and every command acts on nginx.

If `route-off` can't reach Cloudflare: in the dashboard, open the zone, then Workers Routes, and remove `<site>/*`.

A Worker custom domain isn't read. Add that before a site's web server copy is retired.

### Headers a site must send

nginx adds the security headers itself. A Worker sends only what the site's `_headers` says, so every upload, a preview and a dry run included, is refused unless the `/*` rule sends all six. Nothing has been sent anywhere by then, and there is no override. A complete rule, with the values to adjust for the site:

```
/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  X-Frame-Options: SAMEORIGIN
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  Content-Security-Policy: frame-ancestors 'self'
  Permissions-Policy: camera=(), microphone=(), geolocation=()
```

- CSP `frame-ancestors` can stand in for `X-Frame-Options`. When both are there, browsers read `frame-ancestors`, so it can't be open to any site.
- The values are held to the kit's live header check (`securityHeaders.mjs`): HSTS lasts at least 180 days, and the referrer policy isn't one that sends full addresses to other sites. Any Content-Security-Policy and Permissions-Policy will do.
- Another rule may replace a header for its own path, with `! Name` and then the new value. It is refused if it leaves that path without one of the six, alone or together with another rule that matches the same page.
- A line Cloudflare would ignore, rewrite or replace is refused: a rule with two wildcards, a wildcard in the host, a port or `http://`, the same path twice, a placeholder whose name repeats or begins a later one (`/:post/:postId`), a header with no value, a detach that isn't `! Name`. So is a placeholder or `:splat` inside the value of a header this check reads.
- `X-Robots-Tag` with `noindex` or `none` is refused under any rule that matches the live domain, a single path included, because it takes pages out of search. Under another host, such as a preview's, it is fine. For one page, use a robots `meta` tag in the page. A PDF or a feed can't carry one. For a whole site that is meant to be hidden, set `"hidden": true` in its row: that allows a `noindex`, and adds none.

A site with no `worker` key isn't checked: its `_headers` is never read.

### Before and after a move

`scripts/site-move-check.mjs` says whether the site lost anything: addresses, redirects, 404s, robots.txt, content and types, `noindex`, cache times, security headers, private files, TLS, DNS. It reads public pages only, one at a time, and changes nothing. It resolves names over HTTPS at a public resolver, never through the machine's own DNS, and stops if that path is filtered. Run every step on the same machine, with `--build` pointing at the release that is live. The site needs its `worker` key in `fleet.json` by step 2. Write the files outside any repository (`--out`).

```bash
# 1. Before the switch, while nginx serves the site. Keep this file: it can't be taken again.
node scripts/site-move-check.mjs before example.com --build dist --other other.example.net --also /old-address

# 2. Still before the switch: the preview, at the address worker-preview printed.
node scripts/site-move-check.mjs after example.com --build dist --at https://example-com-preview.<account>.workers.dev
node scripts/site-move-check.mjs compare example.com.before.txt example.com.preview.txt

# 3. After route-on.
node scripts/site-move-check.mjs after example.com --build dist --gone https://example-com.<account>.workers.dev
node scripts/site-move-check.mjs compare example.com.before.txt example.com.after.txt
```

| Exit | Meaning | Do |
|---|---|---|
| 0 | no line is worse | do the "by hand" lines; they are not passes |
| 1 | a line is lost or worse, each one named | preview: fix it first. Domain: `route-off` |
| 2 | it could not tell, and a read wrote no file | fix what it names and run it again |

- `--also` adds an address nothing links to, such as a redirect the web server's own config holds. `--other` is another host on the same web server, `--name` a DNS name to compare. Give each once per value, at step 1; the later steps read them again. `--gone` is an address that must be dead once the domain is switched.
- Take all the files on one release. `compare` refuses two builds, and needs a new `before` after a deploy.
- A file holds the site's DNS records and the other hosts' names. Don't commit it.
- It allows these by name and prints each one: `worker-mark` (`x-site-copy: worker`), `http-301` (`http` was 308), `denied-404` (a denied file, or a folder with no page, was 403), `tracker-cors` (the analytics script's own open CORS header, when it had the same before), `short-html` (a 301 from `/x.html` or `/x/index.html` to the short form with the same content, for an address no sitemap, canonical, hreflang or feed names), `https-redirect` (a redirect went to `http` first), `found-now` (a 404 that is now a page in the build) and `older-copy` (Cloudflare's cache held an old copy of a long-lived file, never a page, and the Worker sends the one in the build).
- "Same or stronger" is read strictly. A policy that is stricter in a way it can't show fails, and a person decides.
- A file the web server sends with a long cache time needs the same in `_headers`, robots.txt included: Cloudflare adds a few hours to it today. `_headers` doesn't reach the analytics script. If the preview shows that one kept for less time, set its `Cache-Control` in `scripts/pages/shared/plausible.js`.
- A denied file that is public today, such as `/.well-known/security.txt`, needs its `allow` entry first. Without one it fails.
- A file over 5 MB is compared by its first 5 MB and its length.
- Load time is the middle of five reads. It fails when it is both half as long again and 200 ms slower.
- Every moved site must send HSTS of 180 days or more, once, on everything. One that doesn't today is included.
- A rate limit or a challenge stops the read with exit 2, and so does any error in a `before`. `--pause 300` reads more slowly than the usual 50 ms between requests.
- A site with no sitemap can't be checked with this.
- A source map fails the check, but the upload guard doesn't stop one. Keep them out of the build.
- `/work` on a site where it moves to another host changes its redirect, and nothing allows that yet.

### What runs the script

Requests for static files are free. Only the paths in `WORKER_FIRST` run `scripts/pages/worker.js` and count against the account's daily limit: the analytics proxy, and the error pages asked for by name. A 404 for anything else is a static request, whoever asks. `scripts/pages/prove-routing.sh <wrangler>` shows that on the pinned wrangler's local runtime. Run it again when the wrangler pin, the compatibility date or the list moves.

Cloudflare applies `_headers` to files, and to the 404 page, but not to what the script answers. The engine copies the site's `/*` rule into the script, so both send the same policy headers. It refuses a second `/*` rule and a line that isn't a valid header.

### Files on the deploying machine

- `~/.ship-bot/cloudflare-pages.token`: the API token, alone, mode 600. It needs Workers Scripts (edit) on the account, and Workers Routes (edit) and Zone (read) on the zone.
- `~/.ship-bot/cloudflare-pages.env`: `PLAUSIBLE_ORIGIN`, and one `CLOUDFLARE_ACCOUNT_ID_<SITE>` for each site, for example `CLOUDFLARE_ACCOUNT_ID_EXAMPLE_COM`. There is no shared default, so a site can't be published into the wrong account.

`scripts/test-site-deploy-pages.sh` runs all of this against a pretend account. Name a part (`nginx`, `live`, `routes`, `config`, `guard`, `headers`, `preview`, `pin`) to run only that one.

### Still to be seen on the real service

The stand-in can't show these. The first site's move checks them:

- The six headers arrive as `_headers` says, on a page, on the 404 page and on a path where a rule replaces one with `! Name`. The check reads the file by the pinned wrangler's source and never asks Cloudflare.
- A route laid over a proxied tunnel record takes effect, and how long adding and removing one takes.
- Cloudflare keeps the fail-open setting sent with the route. Its API reference doesn't list that field. `route-on` prints a note if it isn't there.
- The 404 result of `prove-routing.sh`: request a made-up path, then read the Worker's request count.
- `list` shows release ids, not version ids. They come from the message sent with each upload, and `rollback` and `route-on` need them.
- The first deploy of a site is accepted. Cloudflare must answer 404 with code 10007 or 10090 for a Worker that doesn't exist yet.
- A `workers.dev` address answers within a minute of being turned on. That is how long the check waits.
- A deploy leaves the route in place. wrangler's source only touches routes its config names, and the config names none. The check after each deploy would show a lost route.
