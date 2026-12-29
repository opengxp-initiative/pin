/// <reference types="vite/client" />
import React, { useState } from 'react';
import { defaultChatPolicy, modelKinds, type ChatPolicy, type ModelKind, type Rules } from '@pin/privacy';

const captions: Record<ModelKind, string> = {
  person: 'People',
  organization: 'Organizations',
  address: 'Addresses',
  email: 'Email addresses',
  phone: 'Phone numbers',
};

export function ChatPolicyEditor({
  rules,
  set,
  available,
  services,
  admin,
}: {
  rules: Rules;
  set: (patch: Partial<Rules>) => void;
  available: boolean;
  services: { id: string; label: string }[];
  admin: boolean;
}) {
  const chat = rules.chat ?? defaultChatPolicy();
  const update = (patch: Partial<ChatPolicy>) => set({ chat: { ...chat, ...patch } });
  const enabled = chat.detector !== 'off';
  const remote = chat.detector === 'remote';
  const [stack, setStack] = useState(false);
  const [compact, setCompact] = useState(false);
  return (
    <section
      className="privacy-list chat-policy"
      aria-label="Workspace chat protection"
      data-stack={stack}
      data-compact={compact}
    >
      {import.meta.env?.DEV && (
        <details className="chat-policy-tweak">
          <summary>Tweak</summary>
          <label className="privacy-check">
            <input type="checkbox" checked={stack} onChange={() => setStack(!stack)} />
            Stack settings
          </label>
          <label className="privacy-check">
            <input type="checkbox" checked={compact} onChange={() => setCompact(!compact)} />
            Compact categories
          </label>
        </details>
      )}
      <h4>Chat protection</h4>
      <div className="form-grid">
        <label>
          Extra detection
          <select
            value={chat.detector}
            disabled={remote && !admin}
            onChange={event => {
              const detector = event.target.value as ChatPolicy['detector'];
              update({
                detector,
                masking: detector === 'off' ? 'user' : 'required',
                serviceId: detector === 'remote' ? services[0]?.id : undefined,
              });
            }}
          >
            <option value="off">Off · rules only</option>
            <option value="mac">GLiNER · on each Mac</option>
            <option value="company" disabled={!available}>
              GLiNER · company Pin server{available ? '' : ' (not installed)'}
            </option>
            <option value="remote" disabled={!admin || !services.length}>
              Separate company server{!admin ? ' (admin only)' : !services.length ? ' (not configured)' : ''}
            </option>
          </select>
        </label>
        <label>
          Automatic masking
          <select
            disabled={enabled}
            value={chat.masking}
            onChange={e => update({ masking: e.target.value as ChatPolicy['masking'] })}
          >
            <option value="user">On · users can opt out per message</option>
            <option value="required">Required · mask warnings too</option>
            <option value="policy">Off · enforce the rules below</option>
          </select>
        </label>
      </div>
      <p className="caption">
        {remote
          ? 'All clients, including private chat. Pin sends submitted text after rule masking to the selected server. It may still contain personal data. Unsent drafts stay on the device.'
          : chat.detector === 'mac'
            ? 'Requires the GLiNER edition on Apple silicon. Other Pin clients cannot send chat. This checks drafts locally. For independent enforcement use the company server.'
            : chat.detector === 'company'
              ? 'All clients. The Pin server checks submitted messages, including private chat, after rule masking and before storage. No drafts go to a separate service.'
              : 'No model runs. Turn off automatic masking too to keep warnings as warnings. Required masks, blocks and credential protection still apply.'}
      </p>
      {enabled && (
        <>
          <div className="form-grid">
            {remote && (
              <label>
                Company detector
                <select disabled={!admin} value={chat.serviceId} onChange={e => update({ serviceId: e.target.value })}>
                  {!services.some(s => s.id === chat.serviceId) && (
                    <option value={chat.serviceId} disabled>
                      Unavailable · select a server or turn detection off
                    </option>
                  )}
                  {services.map(s => (
                    <option key={s.id} value={s.id}>
                      {s.label} · {s.id}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Minimum model score
              <select value={chat.threshold} onChange={e => update({ threshold: Number(e.target.value) })}>
                {![0.4, 0.6, 0.85].includes(chat.threshold) && (
                  <option value={chat.threshold}>{chat.threshold} · custom</option>
                )}
                <option value="0.4">0.40 · more matches</option>
                <option value="0.6">0.60 · balanced</option>
                <option value="0.85">0.85 · fewer matches</option>
              </select>
            </label>
          </div>
          <fieldset className="privacy-kinds">
            <legend>Model categories</legend>
            {modelKinds.map(kind => {
              const selected = chat.categories.includes(kind);
              return (
                <label className="privacy-check" key={kind}>
                  <input
                    type="checkbox"
                    checked={selected}
                    disabled={selected && chat.categories.length === 1}
                    onChange={() =>
                      update({
                        categories: selected ? chat.categories.filter(k => k !== kind) : [...chat.categories, kind],
                      })
                    }
                  />
                  {captions[kind]}
                  {rules.kindActions[kind] === 'allow' ? ' (disabled below)' : ''}
                </label>
              );
            })}
          </fieldset>
          <p className="caption">
            English and German · 12,000 characters per check. A failed check stops the message. Keep important customer
            names in the glossary.
          </p>
        </>
      )}
    </section>
  );
}
