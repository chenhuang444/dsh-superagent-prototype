# dsh-superagent

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of our team's day-to-day development work, with much of the engineering done by coding agents. Treat it as research code, not production-ready software. It may still contain bugs, and its coding style and engineering practices may be inconsistent. Review and adapt it before using it in your own environment.
>
> We have adapted it for publication, so it is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in the article are directions for future development and are not implemented in this prototype.

dsh-superagent is a proactive coding agent for a code host: one GitHub repository, projects on one or more GitLab servers, or one or more Gerrit projects, packaged as a bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/). It listens to GitHub, GitLab or Gerrit and, optionally, Feishu. When someone allowed asks the agent for work — or when a rule admits proactive work, such as a code-review comment asking for a small fix or a design question — it opens a work item, works on it in its own agent session and directory, and answers in the original conversation, for example with a pull request, merge request or Gerrit change. Rules are deployment-wide and can name the code hosts they apply to; a code-host Source receives ordinary comments by default (new Issues, pull requests, merge requests and CI are opt-in), and its admission table decides which of them become candidates: a person off the allowed list who addresses the agent is an inferred candidate, while one who does not is ignored. On Gerrit, comments that address the agent always wake it and ordinary human comments are received by default too, while pure votes, label changes and system messages never do. New settings start with all eight default rules enabled and the accept mode `auto`; a team can switch to `observe` to record what the agent would accept without doing it, or turn rules off. A deployment can cover several repositories, a GitLab Source can work with several GitLab servers at once (each with its own account and glab), and GitLab can be the primary code host with a Gerrit connection added beside it: a request that spans them opens a requirement group with one work item per repository, whose workers coordinate through peer messages and a shared directory and report once when every repository is done. A web panel shows what needs a person.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## Documentation

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup on GitHub, GitLab or Gerrit, several code hosts and repositories, companion repositories and requirement groups, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source or a forge

## Development

`pnpm check` runs the typecheck, the tests and the build. [CHANGELOG.md](CHANGELOG.md) lists the changes in each release.

## License

[MIT](LICENSE)
