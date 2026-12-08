// The daemon shrinks big images on a worker thread it starts from `image_resizer.js` beside the bundle
// (`threadEntry("image_resizer")`). This file is the fifth compile entry that puts it there, so it must stay at
// `src/image_resizer.ts`.
import "@opencorp/office/runtime/sessions/resize/thread"
