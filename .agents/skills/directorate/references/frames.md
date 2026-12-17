# References and continuity

## Office environments

The [first board](../assets/environments/concepts/cold-office-01.png) sets furnishings and finishes in **04–07**. The [second board](../assets/environments/concepts/cold-office-02.png) sets architectural scale in **11–20**. These selections govern when individual renders differ. R21–R39 are proposals.

The [inventory](../assets/environments/Inventory.md) maps rooms (R), fixtures (F), props (P), materials (M) and staged scenes (S) to PNGs. The [gallery](../assets/environments/index.html) groups them by staff role. The [catalog](../assets/environments/catalog.json) records inputs and prompts.

Useful pairings for [Bureaucratic Brutalism](art-direction.md#bureaucratic-brutalism) include R05’s reachable drawers in R12’s vertical registry, R07’s service bell beneath R11’s buttresses and R14’s glass meeting bridge with the reflected delegates from #44.

## Narrative frames

[Scene pairs](../assets/environments/Inventory.md#scene-pairs) map an original to an empty location and a staged interpretation. S follows the frame number. R has its own sequence. For example, to recast #39, take the gesture from S39 and the room from R33.

| Original | What to carry into a new scene |
| --- | --- |
| [#35 · Coffee break](../assets/35-coffee-break.png) | The cup stays level at a comfortable height for the recipient. Look how far the other colleague has to bend. |
| [#36 · The shadow](../assets/36-the-shadow.png) | Hard daylight gives the branching shadow room to spread. Its owner occupies very little floor space. |
| [#39 · The atrium](../assets/39-the-atrium.png) | All those galleries, and one person waiting for a lift. Keep the button within easy reach. |
| [#41 · Access granted](../assets/41-access-granted.png) | A small movement of the wrist at the reader casts a vast, many-fingered shadow across the paving. Use gate F08 and credential P06. |
| [#42 · The handshake](../assets/42-the-handshake.png) | The officials shake hands. In silhouette one holds up the other’s head for inspection. Keep the shadows joined to the shoes. |
| [#44 · The other attendees](../assets/44-the-other-attendees.png) | The man pouring water appears on both sides of the glass. That agreement makes the extra delegates harder to dismiss. |
| [#46 · Introductions](../assets/46-introductions.png) | A white shirt cuff emerges above the clouds. Its owner has dressed for the meeting. |
| [#48 · Assigned seating](../assets/48-assigned-seating.png) | Pedestrians establish the size of the office block. A coffee mug establishes the size of the workstation it sits in. |
| [#49 · Please ring](../assets/49-please-ring.png) | The [seal](seal.md) identifies the office at a glance. It takes considerably longer to find the person who can help. |

## Character plates

The [casting board](../assets/characters/concepts/staff-01.png) identifies the [Courier, Usher, Archivist, Counsel, Attendant and Operator](../assets/characters/index.html). Each role has thirteen plates under `assets/characters/<role>/`. For a turnaround, combine 01, 06 and 13. Plates 07, 08 and 12 cover high, low and overhead views. [Compare angles](../assets/characters/angles.html) across staff.

[The Executive](../assets/characters/executive/index.html) in _The Exception_ uses separate numbering. Plates 01 and 05 cover eight standing angles, 02 and 06 the smoke and collar, 03 the materials. In [the gate sequence](../assets/characters/executive/08-Gate.png) he carries the case in his left hand and the credential in his right. [Original prompts](../assets/characters/executive/Prompts.md)

## Extending the library

- **Office boards** use ten wide views in two columns and five rows on one portrait PNG. Number new rooms above the highest room ID in either the inventory or the boards. Store the board and prompt in `assets/environments/concepts/`.
- **Narrative frames** are separate 16:9 stills. The first series ran through #55. Continue above the highest assigned number, preserving retired gaps. Keep shortlisted originals. For a batch, a local static gallery pairs each still with its source.
