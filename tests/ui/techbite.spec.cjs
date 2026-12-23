const { test, expect } = require('@playwright/test');

function tabLocator(page, tab) {
  return tab === 'Saved'
    ? page.getByRole('tab', { name: /^Saved(?: \(\d+\))?$/ })
    : page.getByRole('tab', { name: tab, exact: true });
}

async function openTab(page, group, tab) {
  await page.getByRole('tab', { name: group, exact: true }).click();
  await tabLocator(page, tab).click();
}

async function expectNoPageErrors(page, errors) {
  await expect.poll(() => errors).toEqual([]);
}

test.beforeEach(async ({ page }) => {
  await page.goto('/index.html', { waitUntil: 'domcontentloaded' });
});

test('all navigation groups and tabs open without uncaught browser errors', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  const groups = await page.getByRole('tablist').first().getByRole('tab').allTextContents();
  for (const group of groups) {
    await page.getByRole('tab', { name: group, exact: true }).click();
    const tabs = await page.getByRole('tablist').nth(1).getByRole('tab').allTextContents();
    for (const tab of tabs) {
      await page.getByRole('tab', { name: tab, exact: true }).click();
      await expect(page.getByRole('tab', { name: tab, exact: true })).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('#view'), `${group} / ${tab} should render`).not.toBeEmpty();
      const buttonsWithoutHandlers = await page.locator('#view button:not(:disabled)').evaluateAll(buttons =>
        buttons.filter(button => typeof button.onclick !== 'function').map(button => button.textContent.trim())
      );
      expect(buttonsWithoutHandlers, `${group} / ${tab} has a button without a click handler`).toEqual([]);
    }
  }

  await page.getByRole('button', { name: 'Scroll groups left' }).click();
  await page.getByRole('button', { name: 'Scroll groups right' }).click();
  await page.getByRole('button', { name: 'Scroll tabs left' }).click();
  await page.getByRole('button', { name: 'Scroll tabs right' }).click();
  await expectNoPageErrors(page, errors);
});

test('digest search, historical entries, update status, and note actions work', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  const search = page.getByRole('textbox', { name: 'Search the digest' });
  await expect(page.getByText(/News feed last successfully updated/)).toBeVisible();
  const details = page.locator('#view details');
  const openDetails = () => details.evaluateAll(nodes => nodes.filter(node => node.open).length);
  const detailCount = await details.count();
  expect(detailCount).toBeGreaterThan(0);
  await expect.poll(openDetails).toBe(0);
  await page.getByRole('button', { name: 'Expand all' }).click();
  await expect.poll(openDetails).toBe(detailCount);
  await page.getByRole('button', { name: 'Collapse all' }).click();
  await expect.poll(openDetails).toBe(0);

  await search.fill('Spring AI 2.1');
  await expect(page.getByText('Boot 4.0 end of life and Spring AI 2.1')).toBeVisible();

  await page.getByRole('button', { name: 'Auto-check: On' }).click();
  await expect(page.getByRole('button', { name: 'Auto-check: Off' })).toBeVisible();
  await page.getByRole('button', { name: 'Auto-check: Off' }).click();

  await search.fill('a-search-term-with-no-matches');
  await expect(page.getByText(/Nothing found for/)).toBeVisible();
  await page.getByRole('button', { name: 'Save as my note' }).click();
  await page.getByRole('button', { name: 'Expand all' }).click();
  await expect(page.getByText('a-search-term-with-no-matches')).toBeVisible();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();

  await search.fill('');
  await page.getByRole('button', { name: 'Check for latest news' }).click();
  await expect(page.getByText('Not available in this view')).toBeVisible();
  await page.getByRole('button', { name: 'Explain new items' }).click();
  await expect(page.getByText('No unexplained new items.')).toBeVisible();
  await expectNoPageErrors(page, errors);
});

test('Learn reports its offline Claude limitation without breaking the view', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await openTab(page, 'TechBite', 'Learn');

  await page.getByRole('textbox', { name: 'Concept' }).fill('Offline test concept');
  await page.getByRole('button', { name: 'Teach me' }).click();
  await expect(page.getByText('Not available in this view')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Learn' })).toBeVisible();
  await expectNoPageErrors(page, errors);
});

test('interview, mock interview, and Explore controls respond in offline mode', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  await openTab(page, 'Prep', 'Interviews');
  await page.getByRole('button', { name: '☆ Save' }).first().click();
  await expect(page.getByRole('button', { name: '★ Saved' }).first()).toBeVisible();
  await page.getByRole('button', { name: '✓ Seen' }).first().click();
  await openTab(page, 'Code', 'Java');
  await page.getByRole('button', { name: 'Find new questions' }).click();
  await expect(page.getByRole('button', { name: 'Not available in this view' })).toBeVisible();
  await openTab(page, 'Home', 'Saved');
  await expect(page.getByRole('button', { name: 'Undo seen' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Undo seen' }).first().click();
  await expect(page.getByRole('button', { name: '✓ Seen' }).first()).toBeVisible();

  await openTab(page, 'Prep', 'Mock interview');
  await page.getByRole('combobox', { name: 'Topic' }).selectOption('python');
  await page.getByRole('button', { name: 'Ask me a question' }).click();
  await expect(page.getByText('Not available in this view')).toBeVisible();

  await openTab(page, 'TechBite', 'Explore');
  await page.locator('#view details').first().locator('summary').click();
  await page.getByRole('button', { name: 'Start this path' }).first().click();
  await expect(page.getByText('Not available in this view')).toBeVisible();
  await expectNoPageErrors(page, errors);
});

test('Learn creates, quizzes, saves, and restores a lesson when the host bridge is available', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const sample = async () => ({ text: 'A focused tutor response.' });
    sample.limits = async () => ({ webSearch: false });
    sample.json = async prompt => {
      if (prompt.includes('"simple": 2 to 4')) {
        return {
          title: 'Playwright UI Test Concept',
          category: 'Testing',
          simple: 'This is a generated test lesson.',
          analogy: { text: 'A clear analogy.', limits: 'The analogy has limits.' },
          why: { problem: 'A problem.', before: 'An earlier approach.', benefit: 'A benefit.' },
          how: ['First step', 'Second step'],
          flow: ['Input', 'Output'],
          example: { text: 'A small example.', lang: 'JavaScript', code: 'const answer = 42;' },
          uses: ['Automated testing'],
          pros: ['Repeatable'],
          cons: ['Needs setup'],
          myths: ['Tests prove every behavior.'],
          when: 'When checking regressions.',
          whenNot: 'Not as a substitute for review.'
        };
      }
      if (prompt.includes('"quiz": array')) {
        return {
          before: ['Assertions'],
          after: ['Integration tests'],
          quiz: [{ q: 'What does this test verify?', opts: ['A lesson renders', 'Nothing'], a: 0, why: 'The lesson is rendered.' }],
          interview: [{ level: 'Beginner', q: 'Why automate tests?', a: 'To check behavior repeatably.' }]
        };
      }
      return [];
    };
    window.claude = { use: async () => sample };
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openTab(page, 'TechBite', 'Learn');

  await page.getByRole('textbox', { name: 'Concept' }).fill('Playwright UI Test Concept');
  await page.getByRole('button', { name: 'Teach me' }).click();
  await expect(page.getByRole('heading', { name: 'Playwright UI Test Concept' })).toBeVisible();
  await expect(page.getByText('A generated test lesson.')).toBeVisible();
  await expect(page.getByText('Beginner: Why automate tests?')).toBeVisible();

  await page.getByRole('button', { name: 'A lesson renders' }).click();
  await expect(page.getByText('Correct. The lesson is rendered.')).toBeVisible();
  await page.getByRole('button', { name: '☆ Save lesson' }).click();
  await expect(page.getByRole('button', { name: '★ Saved lesson' })).toBeVisible();
  await expectNoPageErrors(page, errors);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await openTab(page, 'TechBite', 'Learn');
  await page.getByRole('button', { name: 'Playwright UI Test Concept (Beginner)' }).first().click();
  await expect(page.getByRole('heading', { name: 'Playwright UI Test Concept' })).toBeVisible();
  await expectNoPageErrors(page, errors);
});

test('technology search, manual approval, source editing, removal, and config import/export work', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await openTab(page, 'Home', 'Manage');

  await page.getByRole('textbox', { name: 'Search technology' }).fill('Spring AI');
  await expect(page.getByText('Spring', { exact: true }).first()).toBeVisible();
  await page.getByRole('textbox', { name: 'Search technology' }).fill('An unlisted technology');
  await page.getByRole('button', { name: 'Discover online' }).click();
  await expect(page.getByText(/Online discovery is not configured/)).toBeVisible();
  await page.getByRole('button', { name: 'Review manual suggestion' }).click();
  await expect(page.getByRole('heading', { name: 'Review technology suggestion' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('heading', { name: 'Review technology suggestion' })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Search technology' }).fill('An unlisted technology');
  await page.getByRole('button', { name: 'Review manual suggestion' }).click();
  await page.getByRole('button', { name: 'Search Again' }).click();
  await expect(page.getByText(/Online discovery is not configured/)).toBeVisible();
  await page.getByRole('textbox', { name: 'Search technology' }).fill('An unlisted technology');
  await page.getByRole('button', { name: 'Review manual suggestion' }).click();
  await page.getByRole('button', { name: 'Reject' }).click();
  await expect(page.getByRole('heading', { name: 'Review technology suggestion' })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Search technology' }).fill('An unlisted technology');
  await page.getByRole('button', { name: 'Review manual suggestion' }).click();

  const sourceUrl = page.getByRole('textbox', { name: 'Source URL' });
  await sourceUrl.fill('javascript:alert(1)');
  await page.getByRole('button', { name: 'Add source for review' }).click();
  await expect(page.getByText(/Only public HTTPS source URLs/)).toBeVisible();
  await sourceUrl.fill('https://example.com/feed.xml');
  await page.getByRole('button', { name: 'Add source for review' }).click();
  await expect(page.getByText('https://example.com/feed.xml')).toBeVisible();
  await page.getByRole('checkbox', { name: 'Approve source https://example.com/feed.xml' }).check();
  await page.getByRole('button', { name: 'Approve Selected Sources' }).click();

  await openTab(page, 'Home', 'Manage');
  await expect(page.getByRole('heading', { name: 'My tracked technologies' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'An unlisted technology' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit sources' }).click();
  const originalSource = page.getByRole('checkbox', { name: 'Approve source https://example.com/feed.xml' });
  await expect(originalSource).toBeChecked();
  const replacementUrl = page.getByRole('textbox', { name: 'Source URL' });
  await replacementUrl.fill('https://updates.example.org/feed.xml');
  await page.getByRole('button', { name: 'Add source for review' }).click();
  const replacementSource = page.getByRole('checkbox', { name: 'Approve source https://updates.example.org/feed.xml' });
  await replacementSource.check();
  await originalSource.uncheck();
  await page.getByRole('button', { name: 'Approve Selected Sources' }).click();
  await openTab(page, 'Home', 'Manage');
  await expect(page.getByRole('link', { name: 'https://updates.example.org/feed.xml' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'https://example.com/feed.xml' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Export approved configuration' }).click();
  await expect(page.getByText(/Export ready/)).toBeVisible();
  await page.getByRole('button', { name: 'Remove technology' }).click();
  await expect(page.getByRole('heading', { name: 'An unlisted technology' })).toHaveCount(0);

  await page.getByRole('textbox', { name: 'Approved technology configuration JSON' }).fill('{"schemaVersion":1,"technologies":[]}');
  await page.getByRole('button', { name: 'Import configuration' }).click();
  await expect(page.getByText(/Imported 0 approved technology configuration/)).toBeVisible();
  await page.getByRole('textbox', { name: 'Approved technology configuration JSON' }).fill('{invalid');
  await page.getByRole('button', { name: 'Import configuration' }).click();
  await expect(page.getByText(/Import rejected; no changes made/)).toBeVisible();

  await page.locator('.qs li').filter({ hasText: 'Java' }).first().getByRole('button', { name: 'Shown' }).click();
  await page.getByRole('tab', { name: 'Code', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Java', exact: true })).toHaveCount(0);
  await openTab(page, 'Home', 'Manage');
  await page.locator('.qs li').filter({ hasText: 'Java' }).first().getByRole('button', { name: 'Hidden' }).click();
  await openTab(page, 'Code', 'Java');
  await expect(page.getByRole('tab', { name: 'Java', exact: true })).toBeVisible();
  await openTab(page, 'Home', 'Manage');
  await page.getByRole('button', { name: 'Show backup text' }).click();
  await expect(page.getByRole('textbox', { name: 'Backup text' })).not.toHaveValue('');
  await page.getByRole('button', { name: 'Restore from text' }).click();
  await expectNoPageErrors(page, errors);
});

test('interactive demos exercise graph, SQL, hashmap, and API controls', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await openTab(page, 'TechBite', 'Demos');

  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.getByRole('button', { name: 'BFS', exact: true }).click();
  await page.getByRole('button', { name: 'Step', exact: true }).click();
  await expect(page.getByText('A', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await page.getByRole('button', { name: 'SQL JOIN', exact: true }).click();
  await page.getByRole('button', { name: 'FULL JOIN' }).click();
  await expect(page.getByText('Everything from both sides is kept, with NULL wherever there is no match.')).toBeVisible();

  await page.getByRole('button', { name: 'HashMap', exact: true }).click();
  await page.getByRole('textbox', { name: 'Key' }).fill('TechBite');
  await page.getByRole('textbox', { name: 'Value' }).fill('works');
  await page.getByRole('button', { name: 'Insert' }).click();
  await page.getByRole('button', { name: 'Look up' }).click();
  await expect(page.getByText(/found after 1 comparison/)).toBeVisible();
  await page.getByRole('button', { name: 'Add colliding keys' }).click();
  await page.getByRole('button', { name: 'Reset', exact: true }).click();

  await page.getByRole('button', { name: 'API request', exact: true }).click();
  await page.getByRole('button', { name: '401 Unauthorized' }).click();
  await page.getByRole('button', { name: 'Next step' }).click();
  await expect(page.getByText('The client resolves the host name with DNS, then opens a TCP connection and a TLS session.')).toBeVisible();
  await page.getByRole('button', { name: 'Back' }).click();
  await expectNoPageErrors(page, errors);
});

test('market holdings, saved links, and revision empty states are usable', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  await openTab(page, 'Market', 'Market Pulse');
  const holding = page.getByRole('textbox', { name: 'Add a holding' });
  await holding.fill('INFY');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Remove INFY' })).toBeVisible();
  await page.getByRole('button', { name: 'Check market news' }).click();
  await expect(page.getByText('Not available in this view')).toBeVisible();
  await page.getByRole('button', { name: 'Remove INFY' }).click();
  await expect(page.getByRole('button', { name: 'Remove INFY' })).toHaveCount(0);

  await openTab(page, 'Home', 'Saved');
  await page.getByRole('textbox', { name: 'Title' }).fill('UI test bookmark');
  await page.getByPlaceholder('https://…').fill('not-a-link');
  await page.getByRole('button', { name: 'Save link' }).click();
  const linkInput = page.getByPlaceholder('Enter a full link starting with https://');
  await expect(linkInput).toBeVisible();
  await linkInput.fill('https://example.com/');
  await page.getByRole('button', { name: 'Save link' }).click();
  await expect(page.getByRole('link', { name: 'UI test bookmark' })).toHaveAttribute('href', 'https://example.com/');
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await openTab(page, 'TechBite', 'Revise');
  await expect(page.getByText('Finish a lesson in Learn and it joins your revision schedule.')).toBeVisible();
  await expectNoPageErrors(page, errors);
});

test('mobile Manage search remains usable without horizontal page overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openTab(page, 'Home', 'Manage');
  await page.getByRole('textbox', { name: 'Search technology' }).fill('Google Antigravity');
  await expect(page.getByRole('button', { name: 'Discover online' })).toBeVisible();
  const widths = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth
  }));
  expect(widths.document).toBeLessThanOrEqual(widths.viewport);
});
