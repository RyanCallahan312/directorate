# Directorate statecharts

Open [the standalone walkthrough](./index.html) in a browser. All 29 charts are visible offline without JavaScript. With JavaScript enabled, use the keyboard-accessible zoom controls to switch to actual size and pan wide diagrams. Each chart links to its `.mmd` source and cites source and test files in the checkout. These are source estimates, not formal model-check results.

Each ranked `.mmd` file is the source of truth for its diagram and notes. To regenerate the HTML from this directory, with the installed Stately and Explain Domain skills:

```sh
python3 build.py \
  "$HOME/.agents/skills/stately/scripts/stately-check" \
  "$HOME/.config/opencode/skills/explain-domain"
```

The build uses Stately's pinned Pele renderer and Explain Domain's `figures.py` kit inliner. It checks that cited line ranges are within file bounds and that each SVG contains the expected number of transitions. It does not verify that citations support the claims, run the plugin or tests, or check the statechart rules. Render an individual SVG with `stately-check render <chart.mmd>` if needed.
