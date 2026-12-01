// In-app dialogs replacing window.confirm / window.prompt.
//
//   await confirmDialog({ title, message, ok: 'Delete', danger: true })  → true | false
//   await promptDialog({ title, value, placeholder, ok, validate })      → string | null
//   await formDialog({ title, fields: [{ key, label, value, placeholder, optional }], ok, validate })
//                                                                        → { key: string } | null
// validate(value) (for a form: validate(values)) may return an error message to keep the dialog open.

import { h } from './ui.js';

function dialog({ title, message = '', fields = null, ok = 'OK', cancel = 'Cancel', danger = false, validate = null }) {
  return new Promise((resolve) => {
    const restore = document.activeElement;
    const inputs = (fields || []).map((f) => h('input', {
      class: 'dlg-in', type: 'text', spellcheck: 'false', value: f.value || '', placeholder: f.placeholder || '',
      'aria-label': f.label || f.placeholder || title,
    }));
    const error = h('div', { class: 'dlg-err', role: 'alert' });
    const okBtn = h('button', { type: 'button', class: `btn ${danger ? 'danger-solid' : 'primary'}` }, ok);
    const cancelBtn = h('button', { type: 'button', class: 'btn' }, cancel);
    const box = h('div', { class: 'dlg', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('h3', { class: 'dlg-t' }, title),
      message ? h('p', { class: 'dlg-m' }, message) : null,
      inputs.map((input, i) => (fields[i].label ? h('label', { class: 'dlg-l' }, fields[i].label, input) : input)),
      error,
      h('div', { class: 'dlg-acts' }, cancelBtn, okBtn));
    const back = h('div', { class: 'dlg-back' }, box);
    const dismissed = fields ? null : false;

    const finish = (value) => {
      back.remove();
      if (restore?.isConnected) restore.focus({ preventScroll: true });
      resolve(value);
    };
    const submit = () => {
      if (!fields) return finish(true);
      const values = {};
      for (const [i, f] of fields.entries()) {
        values[f.key] = inputs[i].value.trim();
        if (!values[f.key] && !f.optional) { inputs[i].focus(); return; }
      }
      const problem = validate?.(values);
      if (problem) { error.textContent = problem; inputs[0].focus(); return; }
      finish(values);
    };

    okBtn.addEventListener('click', submit);
    cancelBtn.addEventListener('click', () => finish(dismissed));
    back.addEventListener('mousedown', (ev) => { if (ev.target === back) finish(dismissed); });
    box.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Escape') { ev.preventDefault(); finish(dismissed); }
      else if (ev.key === 'Enter' && document.activeElement !== cancelBtn) { ev.preventDefault(); submit(); }
      else if (ev.key === 'Tab') { // keep focus inside the dialog
        const items = [...inputs, cancelBtn, okBtn];
        const i = items.indexOf(document.activeElement);
        ev.preventDefault();
        items[(i + (ev.shiftKey ? -1 : 1) + items.length) % items.length].focus();
      }
    });
    // A paste or a copy inside the dialog belongs to its fields, not to the list behind it.
    for (const type of ['paste', 'copy', 'cut']) box.addEventListener(type, (ev) => ev.stopPropagation());
    for (const input of inputs) input.addEventListener('input', () => { error.textContent = ''; });

    document.body.append(back);
    if (inputs.length) { inputs[0].focus(); inputs[0].select(); } else okBtn.focus();
  });
}

export const confirmDialog = (opts) => dialog(opts).then((v) => v === true);
export const promptDialog = ({ value = '', placeholder = '', validate = null, ...opts }) =>
  dialog({ ...opts, fields: [{ key: 'v', value, placeholder }], validate: validate && ((values) => validate(values.v)) })
    .then((values) => values?.v ?? null);
export const formDialog = (opts) => dialog(opts);
