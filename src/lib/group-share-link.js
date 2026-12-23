const SHORT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateShortCode(length = 6) {
  return Array.from({ length }, () =>
    SHORT_CODE_ALPHABET.charAt(Math.floor(Math.random() * SHORT_CODE_ALPHABET.length))).join('');
}

// User codes keep precedence over group codes for existing links.
export async function resolveShareCode(code, { findUser, findGroup }) {
  return (await findUser(code)) || findGroup(code);
}

export async function ensureGroupShortCode({
  userId, readGroup, findUser, findGroup, saveIfMissing, makeCode = () => generateShortCode(10),
}) {
  const group = await readGroup();
  if (group?.shortCode) return group.shortCode;
  if (!group) throw new Error('找不到這本帳本。');
  if (!Array.isArray(group.members) || !group.members.includes(userId)) {
    throw new Error('請由帳本成員首次建立分享連結。');
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = makeCode();
    if (!await resolveShareCode(code, { findUser, findGroup })) return saveIfMissing(code);
  }
  throw new Error('目前無法取得可用的分享代碼，請稍後再試。');
}

export function shareLinkUrl(href, code) {
  const { origin, pathname } = new URL(href);
  const root = pathname.split('/g/')[0].replace(/\/$/, '');
  return origin + root + '/g/' + encodeURIComponent(code);
}

export async function copyShareUrl(url, { clipboard, document }) {
  if (typeof clipboard?.writeText === 'function') {
    try {
      await clipboard.writeText(url);
      return true;
    } catch {
      // Browsers can deny Clipboard API access, including in installed PWAs.
    }
  }
  const input = document.createElement('textarea');
  const active = document.activeElement;
  input.value = url;
  input.readOnly = true;
  input.style.position = 'fixed';
  input.style.opacity = '0';
  document.body.appendChild(input);
  try {
    input.select();
    input.setSelectionRange(0, url.length);
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    input.remove();
    active?.focus?.();
  }
}
