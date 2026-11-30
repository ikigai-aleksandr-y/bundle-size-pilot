# bundle-size-pilot

Private test harness for the bundle-size measurement and the GitHub Issue dashboard.

## Bundle size

[Live dashboard](https://github.com/ikigai-aleksandr-y/bundle-size-pilot/issues?q=label%3Abundle-size)
— a single issue updated on merges to `main` when the built size moves by ≥ 0.05 MB. No commits,
nothing published.

Run it locally:

```sh
npm run size        # desktop, writes bundle-size.desktop.json
npm run size:mobile # mobile
npm run size:gate   # compare dist/ with the last recorded build
npm run size:issue  # dry-run: print the issue body without touching GitHub
```

`public/fixture.bin` is a 512 KB incompressible asset the page fetches so the numbers are not
trivially small.
