const out = document.getElementById('out');
const report = document.getElementById('report');
const lines = [];
const add = (cls, text) => { const li = document.createElement('li'); li.className = cls; li.textContent = text; out.append(li); lines.push(`${cls.toUpperCase()} ${text}`); report.value = lines.join('\n'); };

async function call(token, name) {
  const res = await fetch(`/api/run/${name}`, { method: 'POST', headers: { 'x-verify-token': token } });
  if (res.status === 401) throw new Error('Wrong token.');
  return res.json();
}

document.getElementById('run').addEventListener('click', async (e) => {
  e.target.disabled = true; out.replaceChildren(); lines.length = 0;
  const token = document.getElementById('token').value;
  try {
    const { order } = await (await fetch('/api/tests', { headers: { 'x-verify-token': token } })).json();
    if (!order) throw new Error('Wrong token or the Worker is not configured.');
    await call(token, 'cleanup');
    let failed = 0;
    for (const name of order) {
      const r = await call(token, name);
      if (r.pass) add('pass', `${name} ${r.ms ? `(${r.ms} ms)` : ''} ${r.detail ? JSON.stringify(r.detail).slice(0, 160) : ''}`); else { failed += 1; add('fail', `${name}: ${r.error}`); }
    }
    // Concurrency across SEPARATE requests (possibly separate isolates): 12 tasks, 12 simultaneous claims.
    await call(token, 'cleanup'); // start the race from a clean queue
    await call(token, 'claim_race_setup');
    const results = await Promise.all(Array.from({ length: 12 }, () => call(token, 'claim_race_worker')));
    const ids = results.flatMap((r) => r.detail?.taskIds ?? []);
    const errors = results.filter((r) => !r.pass && r.error);
    if (errors.length) { failed += 1; add('fail', `claim_race_across_requests: ${errors[0].error}`); }
    else if (ids.length !== new Set(ids).size) { failed += 1; add('fail', `claim_race_across_requests: a task was leased twice (${ids.length} leases, ${new Set(ids).size} tasks)`); }
    else if (ids.length !== 12) { failed += 1; add('fail', `claim_race_across_requests: expected 12 leased tasks, got ${ids.length}`); }
    else add('pass', 'claim_race_across_requests: 12 simultaneous requests leased 12 distinct tasks');
    await call(token, 'cleanup');
    add(failed ? 'fail' : 'pass', failed ? `${failed} check(s) FAILED` : 'ALL CHECKS PASSED');
    add('pass', `finished ${new Date().toISOString()}`);
  } catch (err) { add('fail', err.message); } finally { e.target.disabled = false; }
});
