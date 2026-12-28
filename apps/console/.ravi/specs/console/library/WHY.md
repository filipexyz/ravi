# Library / WHY

Until 2026-10-13 skills lived only on each daemon's disk (`~/ravi/plugins`,
git installs) and agents only as rows in the local `ravi.db`. An organization
had no place to keep the procedures its agents share, no way to review a change
before every agent got it, and agents had no search: `ravi skills list` filters
by tag only.

Luís asked for skills that are global to the organization or belong to a
project, that people build together and agents can search, with the same
design for agents. The design study (Claude Doc "Skills e agents por org e
projeto") was approved with all 18 recommended decisions:

- the Console is the source of truth and the daemon caches (1);
- only org and project scopes (2);
- a slug is unique in what an agent sees and Ravi's own skill names are
  reserved (3), so an agent never loads the wrong skill;
- scope admins publish directly, developers propose (4, 5, phase 2);
- Postgres full-text search in the Library's own table, not the knowledge
  module, because knowledge searches one project at a time and scores 500
  chunks in TypeScript (8);
- full-access and grants authorize use, as for local skills (9);
- only skills marked for it reach turns with people from outside (10);
- the package is the existing `SKILL.md` folder (16), published from a folder
  with `ravi skills publish` (17), and the feature is free (18).

Two choices differ from the study: file contents live in Postgres instead of
R2, because skills are small text and this keeps one transaction per publish;
and the existing CLI scopes are reused, like Meetings, so no daemon needs a new
login.

On 2026-10-16 themes and widgets joined the Library (proposal "widgets e tema
da org", decisions W1-W12 as recommended): they need the same scopes, review,
versions and search, so they are two more kinds instead of a new store. They
compile on every write that can make a version current, so a page never gets a
theme that fails contrast or a template that does not parse. Which theme
applies is a pointer per organization and per project, not a flag on the item,
so changing it is one audited write with a plan of the hosts it reaches, and a
theme keeps its slug and history whether or not it is in use.
