# Dashboard "Your projects": remove entries and sync with GitHub

## Request (operator, 2026-12-01, verbatim)

> schau dir project-forge an. auf der dashboard-seite gibt es einen teil your
> projects. ich habe keine möglichkeit einträge zu löschen, obwohl diese in
> github bereits gelöscht sind. ein sync oder löschen funktion wäre
> wünschenswert. bitte anschauen

## Scope the operator chose (2026-12-01)

The operator was shown the two options below and answered "beides" (both).

1. Remove per entry: a session-authenticated way to remove one entry from the
   "Your projects" card on `/dashboard`, with a confirmation, removing the
   entry from project-forge only; the GitHub repository is not touched.
2. Sync with GitHub: check the listed repositories against GitHub with the
   user's stored GitHub token and remove entries whose repository no longer
   exists. Proposed safeguards (from the proposal the operator accepted):
   check first that the token is valid; show which repositories were not
   found and remove them only after a confirmation; for a renamed repository
   update the link instead of removing the entry; users without a stored
   token do not get the sync.

## Known facts at the time of the request

- An entry today is a usage record with a repository URL; removing one via
  the API (`DELETE /api/v1/projects?id=...`, API token) marks it deleted
  instead of erasing it, and the dashboard list already hides such entries.
- Removed entries keep counting toward the daily publish limit; that should
  stay so.
- GitHub answers 404 both for a deleted repository and for one the token
  cannot see.
