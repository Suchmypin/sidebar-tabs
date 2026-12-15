# Contributing to Vertical Tabs

Reports and pull requests are welcome in English or Russian. Use [Issues](https://github.com/Suchmypin/vertical-tabs/issues/new/choose) for reproducible bugs and concrete requests, or [Discussions](https://github.com/Suchmypin/vertical-tabs/discussions) for questions and early ideas.

## Local development

Use Node.js 22+ and Firefox Developer Edition. Load `manifest.json` as a temporary extension from `about:debugging` → **This Firefox**.

```sh
npm test             # unit tests
npm run e2e          # Firefox tests
./build.sh           # build dist/vertical-tabs.xpi
npm run screenshots  # capture Firefox in isolated profiles
```

Set `FIREFOX` to the browser executable if needed. When submitting a PR, describe the user-facing result and how you verified it. For changes to the sidebar, include a screenshot or a short recording when it helps explain the change.
