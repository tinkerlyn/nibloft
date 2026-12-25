# Browser team draft recovery

Account settings uses the [team draft recovery API](../../../../docs/API.md#team-draft-recovery) for eligible Notebook,
Whiteboard and PDF ink. For a PDF, the browser first needs a live recovery scope for the team workspace and a live
edit grant for the exact PDF attachment and revision. Eligibility starts when the user puts the pen, mouse or finger
down. A stroke completed with a trusted pointer release can qualify if it forms a new annotation by itself and the
browser commits and seals the new checkpoint.

Each reference binds one checkpoint to its account, instance, team and workspace. The settings list reads a local
index without opening the PDF or the annotation journal. A download checks the owner's decision online, verifies the
sealed checkpoint under the journal's browser lock, and checks the decision again before releasing a cropped SVG.
The SVG uses the reader's normalized stroke coordinates, translated and cropped around the stroke. It contains only
the stroke path and its style. The original annotation journal remains intact.

Live observations of a changed attachment revision, destination or edit grant invalidate earlier references. An
observed replacement stays invalid if the earlier revision later returns. The server checks the workspace scope and
draft reference. Attachment changes outside the former member's browser may be unknown. Recovery always produces a
standalone SVG from the sealed original. Opening or replaying the annotation requires the reader's ordinary access
and revision checks.

Grouped PDF ink, interrupted gestures, changes to existing annotations, notes, comments, highlights, pasted data and
older unbound drafts require ordinary resource access to return. The same applies when the server does not support
recovery or the browser lacks durable storage, Web Locks or Web Crypto. Browser and phone PWA use the same flow.
Direct desktop uses it when the instance's web origin supports those browser APIs. The iPad and future native phones
use their own session and journal implementations and do not read these browser checkpoints.
