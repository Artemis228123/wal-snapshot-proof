# Workbench accessibility audit

Run `node cli.mjs demo --no-open` and open the printed loopback URL, including `#demo`. Floorp 160.0.1 rendered the torn-tail capture at 1440 × 900 and 390 × 844 at device pixel ratio 1. Both viewports showed job 42 completing on attempt 2, the frame 8 commit that recovers three pages, and the first rejected byte at 9,584 B.

| Interaction | Observed in Floorp |
| --- | --- |
| Open the empty workbench | The intake action is visible and the evidence controls are disabled. |
| Type `page 2` in the search field | Every displayed row belongs to page 2. |
| Tab to the first result and press Enter | The inspector shows frame 1, the matching WAL frame range `[32, 1,080)`, and payload preview `[56, 120)`. |
| Clear the search and select Commit markers | The map shows four commit frames. |
| Choose Zoom in | The selected frame remains visible and rows show payload offsets. |
| Open Page map and choose a page | The workbench returns to the filtered frame map, focuses the latest matching frame, and updates the byte inspector. |
| Activate Inspect selected bytes with Enter | Focus moves to the selected frame heading. At 390 px the SVG labels and hex preview fit without horizontal clipping. |

Run `node scripts/workbench-contrast.mjs` to check the sampled contrast pairs. Text and status labels range from 6.81:1 to 15.22:1. The focus outline measures 7.14:1 against the raised surface. Input borders measure 3.93:1 against the input fill and 3.69:1 against the panel.

[Desktop capture](images/desktop.png) · [Mobile capture](images/mobile.png)
