# Track my BEAST (Access)

A shared tracker for 14-day BEAST access windows, hosted on GitHub Pages.

- **Live page:** `https://<org-or-user>.github.io/<page-repo>/` (filled in after setup)
- **Sign-in:** each person pastes a GitHub token once. No Claude login needed.
- **Data:** kept in a separate **private** repository (`beast-access-data`), never in this one. This repo holds code only.

## How it works

The page talks straight to GitHub from the browser using the person's own token.

- Every save is a commit in the data repo under that person's GitHub account, so the repo history is a full audit trail.
- Open pages check for other people's changes every 20 seconds.

## Files

| File | What it is |
|---|---|
| `index.html` | The page. Built from the master copy by `Build-GitHubPage.ps1`; don't edit it here. |
| `js/github-shim.js` | Token sign-in, plus reading and saving data in the private repo. |
| `js/github-config.js` | Which org and repo hold the data. |

## One-time setup (github.com, no command line)

1. **Data repo.** New repository → owner: the Plexis org → name `beast-access-data` → **Private** → tick "Add a README" → Create.
2. **Admins file.** In the data repo, go to **Add file → Create new file** → name it `config/admins.json` → content:
   `{ "owner": "your-github-login", "editors": ["other-login"] }` → Commit.
3. **Access.** Data repo → **Settings → Collaborators and teams** → add the people (or a team) with **Write**. Anyone who should only look gets **Read**.
4. **Tokens allowed.** An org owner checks **Org settings → Personal access tokens** to confirm fine-grained tokens are allowed, and decides whether they need approval.
5. **Page repo.** New repository → name e.g. `beast-access-tracker` → **Public** (code only) → Create. Upload `index.html` and the `js` folder. Before uploading, put the org name in `js/github-config.js`.
6. **Turn on Pages.** Page repo → **Settings → Pages** → Deploy from a branch → `main` / root → Save. The URL appears there after about a minute.

## Updating the page

1. Change the master page (`tracking-the-beast.html`).
2. Run `Publish-ToGitHub.ps1` (next to the master page). It rebuilds `index.html`, uploads whatever changed, and waits until the live page has it.
   - Without the GitHub CLI: run `Build-GitHubPage.ps1`, then on github.com open this repo → **Add file → Upload files** → drag in `index.html` → **Commit changes**.
3. Refresh the page to see the change. A normal refresh is enough, because scripts load with a version tag.

## Things to know

- Anyone with **Write** on the data repo can change any entry. The owner/Editor-only buttons are enforced by the page, not by GitHub. The commit history shows who changed what, and any change can be undone.
- Tokens expire (the template sets 1 year). When one expires, the page asks for a new one.
- Ticking "Remember me" keeps the token in that browser. Leave it unticked on shared computers.
