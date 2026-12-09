// Temporary: dump OEN calendar DOM structure (removed before merge)
const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch(); const p = await b.newPage();
  await p.goto('https://oen.app.neoncrm.com/nx/portal/event-calendar', { waitUntil: 'load', timeout: 30000 });
  await p.waitForTimeout(5000);
  const r = await p.evaluate(() => {
    const out = {};
    out.th = [...document.querySelectorAll('th')].slice(0, 12).map(t => (t.getAttribute('colspan')||'') + '|' + t.className + '|' + t.textContent.trim().slice(0, 60));
    out.monthish = [...document.querySelectorAll('*')].filter(e => e.children.length === 0 && /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}$/.test(e.textContent.trim())).map(e => e.tagName + '.' + e.className + ' <' + (e.parentElement?.tagName) + '.' + (e.parentElement?.className) + '>: ' + e.textContent.trim());
    out.cells = [...document.querySelectorAll('td')].filter(c => c.querySelector('a')).slice(0, 15).map(c => c.className + ' :: ' + c.innerHTML.replace(/\s+/g, ' ').slice(0, 400));
    out.title = document.title;
    return out;
  });
  console.log(JSON.stringify(r, null, 1));
  await b.close();
})();
