// Keep pending tab objects and DOM drafts intact while a session is held.
// Async children may still finish rendering, but their original container stays
// hidden/inert; Settings has a different container while access is held.
export function createSessionPresentation({ content, hold, settings, body }) {
  return Object.freeze({ set(held, showSettings = false) {
    content.hidden = held; content.inert = held;
    hold.hidden = !held;
    settings.hidden = !held || !showSettings;
    if (held) body.dataset.technicalHeld = 'true';
    else delete body.dataset.technicalHeld;
  } });
}
