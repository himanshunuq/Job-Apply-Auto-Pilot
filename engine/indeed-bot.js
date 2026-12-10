const fs = require('fs');
const path = require('path');
const RecruiterEmailsService = require('./recruiter-emails-service');

class IndeedBot {
  constructor(chrome, ai, settings, logger, dataStore) {
    this.chrome = chrome;
    this.ai = ai;
    this.settings = settings;
    this.logger = logger;
    this.dataStore = dataStore;
    this.shouldStop = false;
    this.platform = 'Indeed';
  }

  stop() {
    this.shouldStop = true;
  }

  async randomDelay(min = 1200, max = 2600) {
    const ms = Math.floor(Math.random() * (max - min + 1)) + min;
    return new Promise(r => setTimeout(r, ms));
  }

  getScenarios() {
    if (Array.isArray(this.settings.search?.indeedSearchQueries) && this.settings.search.indeedSearchQueries.length > 0) {
      return this.settings.search.indeedSearchQueries;
    }
    if (Array.isArray(this.settings.search?.scenarios) && this.settings.search.scenarios.length > 0) {
      return this.settings.search.scenarios;
    }
    return [
      'React Native Developer',
      'Mobile App Developer React Native',
      'React.js Developer TypeScript',
      'Frontend Developer React',
      'Full Stack Developer React Node.js'
    ];
  }

  getFromAgeParam(datePosted) {
    if (datePosted === 'past_24h') return '1';
    if (datePosted === 'past_3d') return '3';
    if (datePosted === 'past_week') return '7';
    if (datePosted === 'past_month') return '30';
    return '7';
  }

  async checkAntiBotGate(page) {
    try {
      return await page.evaluate(() => {
        const title = (document.title || '').toLowerCase();
        const text = (document.body?.innerText || '').toLowerCase();
        const hasVisibleChallenge = Array.from(
          document.querySelectorAll('iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"]')
        ).some(el => el.offsetParent !== null);
        return (
          hasVisibleChallenge ||
          title.includes('just a moment') ||
          title.includes('security check') ||
          text.includes('verify you are human') ||
          text.includes('additional verification required')
        );
      });
    } catch {
      return false;
    }
  }

  async run(onJobProcessed) {
    this.shouldStop = false;
    this.logger('info', 'Indeed', 'Initializing Indeed (in.indeed.com) automation in Chrome...');

    const searchPage = await this.chrome.newPage();
    await searchPage.setViewport({ width: 1280, height: 820 });
    let detailPage = null;

    try {
      const scenarios = this.getScenarios();
      const fromage = this.getFromAgeParam(this.settings.search?.datePosted);
      const rawMaxApps = this.settings.automation?.maxApplicationsPerSession;
      const maxApps = (rawMaxApps === 0 || rawMaxApps === null || rawMaxApps === undefined) ? Infinity : Number(rawMaxApps);
      const maxPages = Math.min(this.settings.automation?.maxPagesPerScenario || 4, 5);
      const minScore = this.settings.automation?.minMatchScore || 65;
      let totalProcessedCount = 0;

      this.logger('info', 'Indeed', `Indeed bot loaded with ${scenarios.length} queries (fromage=${fromage}d).`);

      for (let sIdx = 0; sIdx < scenarios.length; sIdx++) {
        if (this.shouldStop || totalProcessedCount >= maxApps) break;

        const query = scenarios[sIdx];
        for (let pageNum = 0; pageNum < maxPages; pageNum++) {
          if (this.shouldStop || totalProcessedCount >= maxApps) break;

          const startParam = pageNum > 0 ? `&start=${pageNum * 10}` : '';
          const searchUrl = `https://in.indeed.com/jobs?q=${encodeURIComponent(query)}&l=India&fromage=${fromage}&sort=date${startParam}`;

          this.logger('action', 'Indeed', `[Query ${sIdx + 1}/${scenarios.length} | Page ${pageNum + 1}] Navigating to: ${searchUrl}`);
          await searchPage.bringToFront();
          await searchPage.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
          await this.randomDelay(2500, 4000);

          if (await this.checkAntiBotGate(searchPage)) {
            this.logger('warning', 'Indeed', 'Human verification challenge detected on Indeed. Please verify in Chrome and restart.');
            return;
          }

          // Scroll slowly like a human so lazy-loaded job cards render
          await searchPage.evaluate(() => window.scrollBy({ top: 500, behavior: 'smooth' }));
          await this.randomDelay(800, 1400);

          const cards = await searchPage.evaluate(() => {
            const items = Array.from(document.querySelectorAll('div.job_seen_beacon, li.css-1ac2h1w, td.resultContent'));
            const seenJk = new Set();
            const out = [];
            for (const el of items) {
              const titleLink = el.querySelector('a.jcs-JobTitle, h2.jobTitle a, a[data-jk]');
              if (!titleLink) continue;
              const jk = titleLink.getAttribute('data-jk') || (() => {
                const m = (titleLink.href || '').match(/[?&]jk=([a-zA-Z0-9]+)/);
                return m ? m[1] : '';
              })();
              if (!jk || seenJk.has(jk)) continue;
              seenJk.add(jk);

              const title = (titleLink.innerText || '').trim();
              const compEl = el.querySelector('[data-testid="company-name"], .companyName');
              const locEl = el.querySelector('[data-testid="text-location"], .companyLocation');
              const company = (compEl ? compEl.innerText : 'Company').trim();
              const location = (locEl ? locEl.innerText : 'India').trim();
              const easyApply = /easily\s*apply/i.test(el.innerText || '');

              out.push({
                jk,
                title,
                company,
                location,
                easyApply,
                url: `https://in.indeed.com/viewjob?jk=${jk}`
              });
            }
            return out;
          });

          if (cards.length === 0) {
            this.logger('info', 'Indeed', `No job cards found for "${query}" on page ${pageNum + 1}. Moving to next query.`);
            break;
          }

          this.logger('info', 'Indeed', `Found ${cards.length} jobs on page ${pageNum + 1} for "${query}".`);

          for (let i = 0; i < cards.length; i++) {
            if (this.shouldStop || totalProcessedCount >= maxApps) break;

            const card = cards[i];
            const jobId = `indeed-${card.jk}`;

            if (this.settings.automation?.skipAlreadyApplied && this.dataStore?.hasApplied(card.url, card.title, card.company, jobId)) {
              this.logger('info', 'Indeed', `[${i + 1}/${cards.length}] Already processed "${card.title}" at ${card.company}. Skipping.`);
              continue;
            }

            // Open dedicated viewjob page in detailPage so searchPage stays intact
            if (!detailPage || detailPage.isClosed()) {
              detailPage = await this.chrome.newPage();
              await detailPage.setViewport({ width: 1280, height: 820 });
            }

            await detailPage.bringToFront();
            await detailPage.goto(card.url, { waitUntil: 'domcontentloaded', timeout: 35000 });
            await this.randomDelay(2000, 3200);

            if (await this.checkAntiBotGate(detailPage)) {
              this.logger('warning', 'Indeed', 'Human verification challenge appeared on Indeed job page. Please verify in Chrome.');
              return;
            }

            const details = await detailPage.evaluate(() => {
              const descEl = document.querySelector('#jobDescriptionText, .jobsearch-JobComponent-description');
              let description = (descEl ? descEl.innerText : '').trim();
              if (!description) {
                const bodyText = document.body?.innerText || '';
                const idx = bodyText.indexOf('Full job description');
                description = idx >= 0 ? bodyText.slice(idx, idx + 6000) : bodyText.slice(0, 4000);
              }

              const smartApplyLink = document.querySelector('a[href*="smartapply.indeed.com"]');
              const applyButtons = Array.from(document.querySelectorAll('a, button'))
                .filter(el => el.offsetParent !== null)
                .map(el => ({
                  tag: el.tagName,
                  text: (el.innerText || el.getAttribute('aria-label') || '').trim(),
                  href: el.href || '',
                  disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true')
                }))
                .filter(b => /apply\s*(with\s*indeed|now|on\s*company)|^applied/i.test(b.text) || b.href.includes('smartapply.indeed.com'));

              const primaryBtn = smartApplyLink
                ? { tag: 'A', text: (smartApplyLink.innerText || 'Apply with Indeed').trim(), href: smartApplyLink.href, disabled: false }
                : applyButtons[0] || null;

              const appliedBadge = Array.from(document.querySelectorAll('button, span, div')).some(el =>
                /^Applied(\s+on\s+Indeed)?$/i.test((el.innerText || '').trim())
              );

              const isExternal = primaryBtn
                ? (/company\s*site|employer\s*site|apply\s*on\s*company/i.test(primaryBtn.text) ||
                   (Boolean(primaryBtn.href) && !primaryBtn.href.includes('indeed.com')))
                : false;

              return {
                description,
                primaryBtn,
                appliedBadge,
                isExternal
              };
            });

            if (details.appliedBadge || (details.primaryBtn?.disabled && /applied/i.test(details.primaryBtn.text))) {
              this.logger('info', 'Indeed', `Already applied to "${card.title}" at ${card.company}.`);
              onJobProcessed({
                id: jobId,
                platform: 'Indeed',
                title: card.title,
                company: card.company,
                location: card.location,
                url: card.url,
                status: 'already_applied'
              });
              continue;
            }

            if (details.description && this.dataStore?.recruiterEmails) {
              RecruiterEmailsService.extractEmails(details.description).forEach(email => {
                this.dataStore.recruiterEmails.addEmail({
                  email,
                  company: card.company,
                  jobTitle: card.title,
                  jobUrl: card.url,
                  platform: 'Indeed'
                });
              });
            }

            this.logger('action', 'Indeed', `[${i + 1}/${cards.length}] Evaluating "${card.title}" at ${card.company} (${card.location})...`);
            const evaluation = await this.ai.evaluateJobFit(card.title, card.company, details.description || `${card.title} ${card.company}`, card.location);
            this.logger('info', 'Indeed', `Match Score: ${evaluation.score}% — ${evaluation.reasoning}`);

            if (!evaluation.shouldApply || evaluation.score < minScore) {
              onJobProcessed({
                id: jobId,
                platform: 'Indeed',
                title: card.title,
                company: card.company,
                location: card.location,
                url: card.url,
                matchScore: evaluation.score,
                reason: evaluation.reasoning,
                status: 'skipped'
              });
              continue;
            }

            if (this.settings.automation?.simulationMode) {
              this.logger('simulation', 'Simulation', `[Dry-Run] Would apply to "${card.title}" at ${card.company} (${evaluation.score}%).`);
              onJobProcessed({
                id: jobId,
                platform: 'Indeed',
                title: card.title,
                company: card.company,
                location: card.location,
                url: card.url,
                matchScore: evaluation.score,
                status: 'simulated'
              });
              totalProcessedCount++;
              continue;
            }

            if (!details.primaryBtn) {
              this.logger('warning', 'Indeed', `No Apply button found on viewjob page for "${card.title}".`);
              continue;
            }

            if (details.isExternal) {
              this.logger('info', 'Indeed', `"${card.title}" is an external company-site listing. Added to Manual Queue.`);
              onJobProcessed({
                id: jobId,
                platform: 'Indeed',
                title: card.title,
                company: card.company,
                location: card.location,
                url: details.primaryBtn.href || card.url,
                matchScore: evaluation.score,
                status: 'MANUAL_ACTION_REQUIRED',
                notes: 'External company site apply on Indeed'
              });
              continue;
            }

            // Perform Apply with Indeed (smartapply.indeed.com)
            this.logger('action', 'Indeed', `Applying via "${details.primaryBtn.text}" for "${card.title}"...`);
            const applyRes = await this.performSmartApply(detailPage, details.primaryBtn, card);

            if (applyRes.success) {
              this.logger('success', 'Indeed', `Successfully applied to "${card.title}" at ${card.company} via Indeed!`);
              onJobProcessed({
                id: jobId,
                platform: 'Indeed',
                title: card.title,
                company: card.company,
                location: card.location,
                url: card.url,
                matchScore: evaluation.score,
                status: 'applied',
                notes: 'Applied with Indeed (smartapply)'
              });
              totalProcessedCount++;
            } else {
              this.logger('warning', 'Indeed', `Could not auto-submit "${card.title}": ${applyRes.reason}`);
              onJobProcessed({
                id: jobId,
                platform: 'Indeed',
                title: card.title,
                company: card.company,
                location: card.location,
                url: card.url,
                matchScore: evaluation.score,
                status: applyRes.manual ? 'MANUAL_ACTION_REQUIRED' : 'failed',
                reason: applyRes.reason
              });
            }

            await this.randomDelay(1800, 3200);
          }
        }
      }

      this.logger('success', 'Indeed', `Indeed automation finished. Processed ${totalProcessedCount} applications.`);
    } catch (err) {
      this.logger('error', 'Indeed', `Indeed bot error: ${err.message}`);
    } finally {
      if (detailPage && !detailPage.isClosed()) {
        await detailPage.close().catch(() => {});
      }
      // Keep searchPage open if it's on Indeed so the user can see the results
    }
  }

  async performSmartApply(detailPage, primaryBtn, card) {
    if (primaryBtn.href && primaryBtn.href.includes('smartapply.indeed.com')) {
      await detailPage.goto(primaryBtn.href, { waitUntil: 'domcontentloaded', timeout: 35000 });
    } else {
      await detailPage.evaluate(() => {
        const el = Array.from(document.querySelectorAll('a, button')).find(b =>
          b.offsetParent !== null && /apply\s*(with\s*indeed|now)/i.test((b.innerText || b.getAttribute('aria-label') || '').trim())
        );
        if (el) el.click();
      });
    }

    await this.randomDelay(3000, 4500);

    for (let step = 0; step < 12; step++) {
      if (this.shouldStop) return { success: false, reason: 'Stopped by user' };
      if (await this.checkAntiBotGate(detailPage)) {
        return { success: false, manual: true, reason: 'Verification challenge during Indeed Apply' };
      }

      const submitted = await detailPage.evaluate(() => {
        const text = (document.body?.innerText || '').toLowerCase();
        return (
          text.includes('your application has been submitted') ||
          text.includes('application submitted') ||
          text.includes('you have applied')
        );
      });

      if (submitted) return { success: true };

      // Upload resume if file input is present and resume.pdf exists
      const resumePath = path.resolve(__dirname, '..', 'config', 'resume.pdf');
      if (fs.existsSync(resumePath)) {
        const fileInput = await detailPage.$('input[type="file"]');
        if (fileInput) {
          await fileInput.uploadFile(resumePath).catch(() => {});
          await this.randomDelay(1200, 2000);
        }
      }

      // Fill visible form questions (text, number, textarea, select, radios)
      await this.fillIndeedQuestions(detailPage, card);

      // Scroll down so Continue / Submit button is in view
      await detailPage.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }));
      await this.randomDelay(600, 1000);

      // Click Submit or Continue ONLY by explicit label/testid (never blind button[type="submit"])
      const btnAction = await detailPage.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('button, a[role="button"]'))
          .filter(b => b.offsetParent !== null && !b.disabled);

        const submitBtn = buttons.find(b => {
          const txt = (b.innerText || '').trim();
          const tid = (b.getAttribute('data-testid') || '').toLowerCase();
          return /^submit\s*(your\s*)?application$/i.test(txt) || tid.includes('submit-application');
        });
        if (submitBtn) {
          submitBtn.click();
          return 'submitted';
        }

        const nextBtn = buttons.find(b => {
          const txt = (b.innerText || '').trim();
          const tid = (b.getAttribute('data-testid') || '').toLowerCase();
          return /^(continue|next|review\s*your\s*application)$/i.test(txt) || tid.includes('continue-button');
        });
        if (nextBtn) {
          nextBtn.click();
          return 'continued';
        }

        return 'none';
      });

      if (btnAction === 'none') {
        return { success: false, manual: true, reason: 'No Continue/Submit button found on Indeed Apply step' };
      }

      await this.randomDelay(2500, 3800);
    }

    const finalSubmitted = await detailPage.evaluate(() => {
      const text = (document.body?.innerText || '').toLowerCase();
      return text.includes('your application has been submitted') || text.includes('application submitted');
    }).catch(() => false);

    return finalSubmitted
      ? { success: true }
      : { success: false, manual: true, reason: 'Reached max steps without submission confirmation' };
  }

  async fillIndeedQuestions(page, card) {
    // 1. Handle text / number / textarea / select inputs
    const questions = await page.evaluate(() => {
      const results = [];
      const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"]):not([type="file"]):not([type="submit"]):not([type="radio"]):not([type="checkbox"]), textarea, select'));
      for (const el of inputs) {
        if (el.offsetParent === null) continue;
        const val = (el.value || '').trim();
        if (val && el.tagName !== 'SELECT') continue;

        let label = '';
        if (el.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl) label = lbl.innerText;
        }
        if (!label) {
          const parentLbl = el.closest('label, fieldset, [class*="question"], [data-testid*="question"]');
          if (parentLbl) label = parentLbl.innerText;
        }
        label = (label || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim();
        if (!label) continue;

        const options = el.tagName === 'SELECT'
          ? Array.from(el.options).map(o => o.text.trim()).filter(Boolean)
          : [];

        el.setAttribute('data-indeed-q-id', String(results.length));
        results.push({
          idx: results.length,
          tag: el.tagName.toLowerCase(),
          type: el.type || 'text',
          label: label.slice(0, 220),
          options
        });
      }
      return results;
    });

    for (const q of questions) {
      const ansObj = await this.ai.answerFormQuestion(q.label, q.options, q.type, {
        jobTitle: card.title,
        company: card.company
      });
      const answer = ansObj?.answer;
      if (!answer) continue;

      await page.evaluate((idx, val, tag) => {
        const el = document.querySelector(`[data-indeed-q-id="${idx}"]`);
        if (!el) return;
        if (tag === 'select') {
          const opt = Array.from(el.options).find(o => o.text.trim().toLowerCase() === String(val).toLowerCase()) ||
                      Array.from(el.options).find(o => o.text.trim().toLowerCase().includes(String(val).toLowerCase()));
          if (opt) {
            el.value = opt.value;
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
        } else {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set ||
                         Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
          if (setter && el instanceof HTMLInputElement) setter.call(el, String(val));
          else el.value = String(val);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }, q.idx, answer, q.tag);
    }

    // 2. Handle radio fieldsets
    const radioGroups = await page.evaluate(() => {
      const groups = [];
      const fieldsets = Array.from(document.querySelectorAll('fieldset'));
      for (const fsEl of fieldsets) {
        if (fsEl.offsetParent === null) continue;
        const radios = Array.from(fsEl.querySelectorAll('input[type="radio"]'));
        if (radios.length === 0 || radios.some(r => r.checked)) continue;
        const legend = fsEl.querySelector('legend');
        const label = (legend ? legend.innerText : fsEl.innerText || '').replace(/\s+/g, ' ').trim();
        const options = radios.map(r => {
          const lbl = r.closest('label') || (r.id ? document.querySelector(`label[for="${CSS.escape(r.id)}"]`) : null);
          return (lbl ? lbl.innerText : r.value || '').trim();
        }).filter(Boolean);
        fsEl.setAttribute('data-indeed-fs-id', String(groups.length));
        groups.push({ idx: groups.length, label: label.slice(0, 220), options });
      }
      return groups;
    });

    for (const rg of radioGroups) {
      if (!rg.label || rg.options.length === 0) continue;
      const ansObj = await this.ai.answerFormQuestion(rg.label, rg.options, 'radio', {
        jobTitle: card.title,
        company: card.company
      });
      const answer = ansObj?.answer;
      if (!answer) continue;

      await page.evaluate((idx, val) => {
        const fsEl = document.querySelector(`[data-indeed-fs-id="${idx}"]`);
        if (!fsEl) return;
        const radios = Array.from(fsEl.querySelectorAll('input[type="radio"]'));
        const target = radios.find(r => {
          const lbl = r.closest('label') || (r.id ? document.querySelector(`label[for="${CSS.escape(r.id)}"]`) : null);
          const txt = (lbl ? lbl.innerText : r.value || '').trim().toLowerCase();
          return txt === String(val).toLowerCase() || txt.includes(String(val).toLowerCase());
        });
        if (target) target.click();
      }, rg.idx, answer);
    }
  }
}

module.exports = IndeedBot;
