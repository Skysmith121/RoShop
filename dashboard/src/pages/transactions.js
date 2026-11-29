import { api, apiRaw } from '../services/api.js';
import { banner, confirmDialog, errorBanner, fmtDate, fmtNumber, h, toast, withBusy, clear, setChildren } from '../components/ui.js';
import { can, shell } from '../components/shell.js';

const PAGE = 50;
const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function renderTransactions(ctx, root, guild) {
  const archiveBox = h('div', {}, h('p', { class: 'muted' }, 'Loading archive status…'));
  const tbody = h('tbody', {});
  const more = h('div', { class: 'row' });
  const notice = h('div', {});
  const content = h('div', { class: 'stack' },
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Transactions'), h('p', { class: 'muted' }, 'Resolved orders. Only the reference ID and time are stored.'))),
    notice, archiveBox,
    h('div', { class: 'table-wrap' }, h('table', { class: 'ledger', id: 'ledger' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Result'), h('th', {}, 'Reference ID'), h('th', {}, 'Processed'), h('th', {}, 'Archive'))), tbody)),
    more);
  root.append(shell({ me: ctx.me, guild, active: '/transactions', content }));

  let offset = 0;
  let downloaded = null; // { archiveId, sha256 } once this browser holds a verified copy

  const row = (t) => h('tr', { class: t.outcome === 'successful' ? 'ok' : 'bad' },
    h('td', {}, h('span', { class: `pill ${t.outcome === 'successful' ? 'ok' : 'bad'}` }, t.outcome === 'successful' ? 'Successful' : 'Failed')),
    h('td', {}, h('span', { class: 'mono' }, t.referenceId), ' ',
      h('button', { class: 'btn small ghost', title: 'Copy reference ID', onclick: async (e) => { try { await navigator.clipboard.writeText(t.referenceId); toast('Copied'); } catch { e.target.textContent = 'Copy failed'; } } }, 'Copy')),
    h('td', {}, fmtDate(t.processedAt)),
    h('td', {}, t.archiveId ? h('span', { class: 'pill warn' }, 'In archive batch') : h('span', { class: 'faint' }, '—')));

  async function loadRows(reset) {
    if (reset) { offset = 0; clear(tbody); }
    const r = await api('GET', `/api/guilds/${guild.id}/transactions?limit=${PAGE}&offset=${offset}`);
    if (reset && r.transactions.length === 0) tbody.append(h('tr', {}, h('td', { colspan: 4, class: 'empty' }, 'No transactions yet. They appear here when staff mark an order Successful or Failed.')));
    r.transactions.forEach((t) => tbody.append(row(t)));
    offset += r.transactions.length;
    clear(more);
    if (r.transactions.length === PAGE) more.append(h('button', { class: 'btn ghost', id: 'load-more', onclick: (e) => withBusy(e.target, () => loadRows(false).catch((er) => setChildren(notice, errorBanner(er)))) }, 'Load more'));
  }

  async function download(batch, button) {
    const res = await apiRaw(`/api/guilds/${guild.id}/archive/${batch.archiveId}/download`);
    const buffer = await res.arrayBuffer();
    const sha256 = hex(await crypto.subtle.digest('SHA-256', buffer));
    if (sha256 !== res.headers.get('x-content-sha256')) throw new Error('The downloaded file failed its integrity check. Please try again.');
    const url = URL.createObjectURL(new Blob([buffer], { type: 'application/json' }));
    const a = h('a', { href: url, download: `${batch.archiveId}.json` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    downloaded = { archiveId: batch.archiveId, sha256 };
    button.dispatchEvent(new CustomEvent('downloaded'));
    drawArchive(batch);
  }

  async function confirm(batch) {
    const ok = await confirmDialog({
      title: 'Clear archived records?',
      body: `This permanently removes the ${batch.recordCount} archived records from RoShop's database. Only do this after the downloaded file is saved somewhere safe.`,
      confirmLabel: 'Yes, I saved the file', danger: true,
    });
    if (!ok) return;
    await api('POST', `/api/guilds/${guild.id}/archive/${batch.archiveId}/confirm`, { sha256: downloaded.sha256 });
    downloaded = null;
    toast('Archive confirmed and records cleared');
    await refresh();
  }

  function drawArchive(batch, untagged = 0) {
    clear(archiveBox);
    if (!batch) {
      archiveBox.append(h('div', { class: 'card tight', id: 'archive-card' }, h('strong', {}, 'Next archive: '), `${fmtNumber(Math.max(0, 100 - untagged))} more transactions`, h('span', { class: 'faint' }, ` (${fmtNumber(untagged)} of 100 collected). Every 100 resolved transactions you can download them as a JSON file and clear them.`)));
      return;
    }
    const mine = downloaded?.archiveId === batch.archiveId;
    const err = h('div', {});
    const dlBtn = h('button', { class: 'btn accent', id: 'download-archive' }, mine ? 'Download again' : 'Download archive (JSON)');
    dlBtn.addEventListener('click', () => withBusy(dlBtn, async () => { clear(err); try { await download(batch, dlBtn); } catch (e) { err.append(errorBanner(e)); } }));
    const parts = [h('h2', {}, 'Archive ready'),
      h('p', {}, `${batch.recordCount} transactions (${batch.successfulCount} successful, ${batch.failedCount} failed). They stay in the database until you confirm below.`),
      h('div', { class: 'row' }, dlBtn)];
    if (batch.status === 'confirmed') {
      const retry = h('button', { class: 'btn', id: 'retry-cleanup' }, 'Finish clearing');
      retry.addEventListener('click', () => withBusy(retry, async () => { try { await refresh(); } catch (e) { err.append(errorBanner(e)); } }));
      parts.push(banner('warn', 'You already confirmed this archive. The cleanup was interrupted and is being finished.'), retry);
    } else if (mine) {
      const confirmBtn = h('button', { class: 'btn danger', id: 'confirm-archive' }, 'I saved the file: confirm and clear records');
      confirmBtn.addEventListener('click', () => withBusy(confirmBtn, async () => { clear(err); try { await confirm(batch); } catch (e) { err.append(errorBanner(e)); } }));
      parts.push(banner('ok', 'File downloaded and verified. Keep it somewhere safe, then confirm.'), confirmBtn);
    } else {
      parts.push(h('p', { class: 'faint' }, 'Download the file first. The confirm button appears once your browser has a verified copy.'));
    }
    parts.push(err);
    archiveBox.append(h('div', { class: 'card stack', id: 'archive-card' }, ...parts));
  }

  const showHistory = can(guild, 'transactions.history');
  const showArchive = can(guild, 'archive.manage');
  async function refresh() {
    if (showArchive) { const a = await api('GET', `/api/guilds/${guild.id}/archive`); drawArchive(a.openBatch, a.untagged); } else clear(archiveBox);
    if (showHistory) await loadRows(true);
  }
  if (!showHistory) { clear(tbody); more.remove(); }
  try { await refresh(); } catch (e) { setChildren(notice, errorBanner(e)); clear(archiveBox); }
}
