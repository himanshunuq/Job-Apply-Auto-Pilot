const fs = require('fs');
const path = require('path');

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
      'Mobile Developer',
      'Software Engineer',
      'React.js Developer',
      'Frontend Developer',
      'Backend Developer'
    ];
  }

  getFromAgeParam(datePosted) {
    if (datePosted === 'past_24h') return '1';
    if (datePosted === 'past_3d') return '3';
    if (datePosted === 'past_week') return '7';
    if (datePosted === 'past_month') return '30';
    return '3';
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

      const processedKeys = new Set();
      if (this.dataStore && typeof this.dataStore.getApplications === 'function') {
        for (const app of this.dataStore.getApplications({ limit: 1000 })) {
          const st = (app.status || '').toLowerCase();
          if (st === 'applied' || st === 'applied_confirmed' || st === 'already_applied') {
            if (app.id) processedKeys.add(String(app.id));
            if (app.url) processedKeys.add(String(app.url));
            if (app.title && app.company) {
              processedKeys.add(`${app.title.toLowerCase().trim()}|${app.company.toLowerCase().trim()}`);
            }
          }
        }
      }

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

          // Scroll slowly down the search results page like a human so all cards load
          await searchPage.evaluate(() => window.scrollBy({ top: 450, behavior: 'smooth' }));
          await this.randomDelay(900, 1400);
          await searchPage.evaluate(() => window.scrollBy({ top: 450, behavior: 'smooth' }));
          await this.randomDelay(700, 1100);
          await searchPage.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
          await this.randomDelay(500, 800);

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
            // If 24h/3d filter returned 0 cards on page 1, retry with 7-day window
            if (pageNum === 0 && (fromage === '1' || fromage === '3')) {
              const fallbackUrl = `https://in.indeed.com/jobs?q=${encodeURIComponent(query)}&l=India&fromage=7&sort=date`;
              this.logger('info', 'Indeed', `No 24h jobs for "${query}". Trying past 7 days: ${fallbackUrl}`);
              await searchPage.goto(fallbackUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
              await this.randomDelay(2500, 3500);
              const retryCards = await searchPage.evaluate(() => {
                const items = Array.from(document.querySelectorAll('div.job_seen_beacon, li.css-1ac2h1w, td.resultContent'));
                const seenJk = new Set();
                const out = [];
                for (const el of items) {
                  const titleLink = el.querySelector('a.jcs-JobTitle, h2.jobTitle a, a[data-jk]');
                  if (!titleLink) continue;
                  const jk = titleLink.getAttribute('data-jk') || '';
                  if (!jk || seenJk.has(jk)) continue;
                  seenJk.add(jk);
                  out.push({
                    jk,
                    title: (titleLink.innerText || '').trim(),
                    company: (el.querySelector('[data-testid="company-name"], .companyName')?.innerText || 'Company').trim(),
                    location: (el.querySelector('[data-testid="text-location"], .companyLocation')?.innerText || 'India').trim(),
                    easyApply: /easily\s*apply/i.test(el.innerText || ''),
                    url: `https://in.indeed.com/viewjob?jk=${jk}`
                  });
                }
                return out;
              });
              if (retryCards.length > 0) {
                cards.push(...retryCards);
              }
            }
            if (cards.length === 0) {
              this.logger('info', 'Indeed', `No job cards found for "${query}" on page ${pageNum + 1}. Moving to next query.`);
              break;
            }
          }

          this.logger('info', 'Indeed', `Found ${cards.length} jobs on page ${pageNum + 1} for "${query}".`);

          for (let i = 0; i < cards.length; i++) {
            if (this.shouldStop || totalProcessedCount >= maxApps) break;

            const card = cards[i];
            const jobId = `indeed-${card.jk}`;
            const comboKey = `${card.title.toLowerCase().trim()}|${card.company.toLowerCase().trim()}`;

            if (this.settings.automation?.skipAlreadyApplied && (processedKeys.has(jobId) || processedKeys.has(card.url) || processedKeys.has(comboKey))) {
              this.logger('info', 'Indeed', `[${i + 1}/${cards.length}] Already processed "${card.title}" at ${card.company}. Skipping.`);
              continue;
            }
            processedKeys.add(jobId);
            processedKeys.add(comboKey);

            if (!card.easyApply) {
              this.logger('info', 'Indeed', `[${i + 1}/${cards.length}] Skipping "${card.title}" (not Apply with Indeed / external redirect).`);
              continue;
            }

            if (/\b(senior|sr\.?|lead|principal|staff|manager|architect|director|firmware|devops|support|gtm|sales|qa|tester|data\s*analyst|recruiter|hr)\b/i.test(card.title)) {
              this.logger('info', 'Indeed', `[${i + 1}/${cards.length}] Skipping "${card.title}" (senior/non-matching title).`);
              continue;
            }

            // Visually scroll the card into view & click it on searchPage so scrolling is visible
            await searchPage.bringToFront();
            await searchPage.evaluate((jk) => {
              const link = document.querySelector(`a[data-jk="${jk}"], a[href*="jk=${jk}"]`);
              if (link) {
                link.scrollIntoView({ block: 'center', behavior: 'smooth' });
                link.click();
              }
            }, card.jk).catch(() => {});
            await this.randomDelay(900, 1500);

            // Open dedicated viewjob page in detailPage so we always get full description & smartapply link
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

            if (details.description && this.dataStore?.recruiterEmails && typeof this.dataStore.recruiterEmails.extractEmailsFromText === 'function') {
              try {
                this.dataStore.recruiterEmails.extractEmailsFromText(details.description, {
                  company: card.company,
                  jobTitle: card.title,
                  jobUrl: card.url,
                  platform: 'Indeed'
                });
              } catch {}
            }

            this.logger('action', 'Indeed', `[${i + 1}/${cards.length}] Evaluating "${card.title}" at ${card.company} (${card.location})...`);
            const evaluation = this.ai.evaluateJobMatch(card.title, details.description || `${card.title} ${card.company}`, card.company);
            const evalScore = evaluation.matchScore !== undefined ? evaluation.matchScore : (evaluation.score || 0);
            const evalReasoning = evaluation.reasoning || evaluation.reason || '';
            const shouldApply = evaluation.shouldApply !== false && evalScore >= minScore;
            this.logger('info', 'Indeed', `Match Score: ${evalScore}% — ${evalReasoning}`);

            if (!shouldApply) {
              onJobProcessed({
                id: jobId,
                platform: 'Indeed',
                title: card.title,
                company: card.company,
                location: card.location,
                url: card.url,
                matchScore: evalScore,
                reason: evalReasoning,
                status: 'skipped'
              });
              continue;
            }

            if (this.settings.automation?.simulationMode) {
              this.logger('simulation', 'Simulation', `[Dry-Run] Would apply to "${card.title}" at ${card.company} (${evalScore}%).`);
              onJobProcessed({
                id: jobId,
                platform: 'Indeed',
                title: card.title,
                company: card.company,
                location: card.location,
                url: card.url,
                matchScore: evalScore,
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
              this.logger('info', 'Indeed', `Skipping "${card.title}" — redirects to external site (only Apply with Indeed enabled).`);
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
                matchScore: evalScore,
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
                matchScore: evalScore,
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

      if (submitted) {
        // Click "Return to job search" if visible, then return success
        await detailPage.evaluate(() => {
          const ret = Array.from(document.querySelectorAll('a, button')).find(el =>
            /return\s*to\s*job\s*search/i.test((el.innerText || '').trim())
          );
          if (ret) ret.click();
        }).catch(() => {});
        await this.randomDelay(1000, 1500);
        return { success: true };
      }

      // Upload resume if file input is present and resume.pdf exists
      const resumePath = path.resolve(__dirname, '..', 'config', 'resume.pdf');
      if (fs.existsSync(resumePath)) {
        const fileInput = await detailPage.$('input[type="file"]');
        if (fileInput) {
          await fileInput.uploadFile(resumePath).catch(() => {});
          await this.randomDelay(1200, 2000);
        }
      }

      // Fill visible form questions (text, number, textarea, select, radios, checkboxes)
      await this.fillIndeedQuestions(detailPage, card);

      // If on Resume step and a radio option exists without selection, select the first resume option
      await detailPage.evaluate(() => {
        const resumeCard = document.querySelector('input[type="radio"][name*="resume" i], [data-testid*="resume" i] input[type="radio"]');
        if (resumeCard && !resumeCard.checked) {
          resumeCard.click();
        }
      }).catch(() => {});

      // Scroll smoothly down to the bottom so "Submit your application" / "Continue" renders & is visible
      await detailPage.evaluate(() => {
        window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
        document.documentElement.scrollTop = document.documentElement.scrollHeight;
      });
      await this.randomDelay(1000, 1600);

      // Wait briefly for Submit / Continue button if review-module is still rendering
      let btnAction = 'none';
      for (let attempt = 0; attempt < 4; attempt++) {
        btnAction = await detailPage.evaluate(() => {
          const buttons = Array.from(document.querySelectorAll('button, a[role="button"]'))
            .filter(b => !b.disabled && b.getBoundingClientRect().height > 0);

          const submitBtn = buttons.find(b => {
            const txt = (b.innerText || '').replace(/\s+/g, ' ').trim();
            const tid = (b.getAttribute('data-testid') || '').toLowerCase();
            return /^submit\s*(your\s*)?application$/i.test(txt) || tid.includes('submit-application');
          });
          if (submitBtn) {
            submitBtn.scrollIntoView({ block: 'center', behavior: 'smooth' });
            submitBtn.click();
            return 'submitted';
          }

          const nextBtn = buttons.find(b => {
            const txt = (b.innerText || '').replace(/\s+/g, ' ').trim();
            const tid = (b.getAttribute('data-testid') || '').toLowerCase();
            return /^(continue|continue\s*applying|save\s*and\s*continue|next|review\s*your\s*application)$/i.test(txt) ||
                   tid.includes('continue-button') ||
                   tid.includes('ia-continue-button');
          });
          if (nextBtn) {
            nextBtn.scrollIntoView({ block: 'center', behavior: 'smooth' });
            nextBtn.click();
            return 'continued';
          }

          return 'none';
        });
        if (btnAction !== 'none') break;
        await detailPage.evaluate(() => window.scrollBy({ top: 400, behavior: 'smooth' }));
        await this.randomDelay(900, 1300);
      }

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
      let answer = await this.ai.answerScreeningQuestionAI(q.label, q.options, q.type, {
        jobTitle: card.title,
        company: card.company,
        platform: 'Indeed'
      });

      // Deterministic CV fallbacks if AI is throttled or returns empty
      const l = q.label.toLowerCase();
      if (!answer) {
        if (/available\s*from|start\s*date|joining\s*date/i.test(l)) {
          const d = new Date(Date.now() + 15 * 86400000);
          answer = q.type === 'date' ? d.toISOString().slice(0, 10) : '15 days';
        } else if (/date\s*of\s*birth|dob/i.test(l)) {
          answer = q.type === 'date' ? '2001-03-11' : '11/03/2001';
        } else if (/postal|zip|pin/i.test(l)) {
          answer = '560100';
        } else if (/address|street/i.test(l)) {
          answer = 'Electronic City, Phase 2, Bengaluru, India';
        } else if (/city/i.test(l)) {
          answer = 'Bengaluru';
        } else if (/state/i.test(l)) {
          answer = 'Karnataka';
        } else if (/country/i.test(l)) {
          answer = 'India';
        } else if (/qualification|highest.*degree|education|degree/i.test(l)) {
          answer = 'Master of Computer Applications (MCA)';
        } else if (/university|college|institution|school/i.test(l)) {
          answer = 'Lovely Professional University';
        } else if (/graduation\s*year|passing\s*year|pass\s*out/i.test(l)) {
          answer = '2024';
        } else if (/cgpa|gpa|percentage|marks/i.test(l)) {
          answer = '7.87';
        } else if (/current.*company|employer/i.test(l)) {
          answer = 'Tech Mahindra';
        } else if (/current.*(?:title|designation|role)/i.test(l)) {
          answer = 'Associate Software Engineer';
        } else if (/expected.*(?:salary|ctc|compensation|pay)/i.test(l)) {
          answer = q.type === 'number' ? '1000000' : '10 LPA';
        } else if (/current.*(?:salary|ctc|compensation|pay)/i.test(l)) {
          answer = q.type === 'number' ? '435000' : '4.35 LPA';
        } else if (/notice/i.test(l)) {
          answer = q.type === 'number' ? '15' : '15 days';
        } else if (/years|experience/i.test(l)) {
          answer = '2';
        } else if (/sponsorship|visa/i.test(l)) {
          answer = 'No';
        } else if (/relocat|commute|authorized|eligible|comfortable|willing|background/i.test(l)) {
          answer = 'Yes';
        }
      }
      if (!answer) continue;

      if (q.tag === 'select') {
        await page.evaluate((idx, val) => {
          const el = document.querySelector(`[data-indeed-q-id="${idx}"]`);
          if (!el) return;
          const opt = Array.from(el.options).find(o => o.text.trim().toLowerCase() === String(val).toLowerCase()) ||
                      Array.from(el.options).find(o => o.text.trim().toLowerCase().includes(String(val).toLowerCase()));
          if (opt) {
            el.value = opt.value;
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }, q.idx, answer);
      } else {
        // Use real focus + keyboard typing so React controlled inputs on smartapply.indeed.com always register
        const handle = await page.$(`[data-indeed-q-id="${q.idx}"]`);
        if (handle) {
          await handle.evaluate(el => el.scrollIntoView({ block: 'center' })).catch(() => {});
          await handle.click({ clickCount: 3 }).catch(() => {});
          await handle.type(String(answer), { delay: 15 }).catch(async () => {
            await page.evaluate((idx, val) => {
              const el = document.querySelector(`[data-indeed-q-id="${idx}"]`);
              if (!el) return;
              el.value = String(val);
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }, q.idx, answer);
          });
          await page.evaluate(el => el.blur(), handle).catch(() => {});
        }
      }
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
      const answer = await this.ai.answerScreeningQuestionAI(rg.label, rg.options, 'radio', {
        jobTitle: card.title,
        company: card.company,
        platform: 'Indeed'
      });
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

    // 3. Handle checkboxes (consent / agreement / skill confirmations)
    const checkboxes = await page.evaluate(() => {
      const list = [];
      const cbs = Array.from(document.querySelectorAll('input[type="checkbox"]'));
      for (const cb of cbs) {
        if (cb.offsetParent === null || cb.checked) continue;
        const lbl = cb.closest('label') || (cb.id ? document.querySelector(`label[for="${CSS.escape(cb.id)}"]`) : null);
        const text = (lbl ? lbl.innerText : cb.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        cb.setAttribute('data-indeed-cb-id', String(list.length));
        list.push({ idx: list.length, text });
      }
      return list;
    });

    for (const cb of checkboxes) {
      if (!cb.text) continue;
      // Check required consent/terms or skills matching candidate CV
      const shouldCheck = /agree|consent|confirm|acknowledge|terms|react|typescript|javascript|node|mobile|ios|android|bengaluru|relocate/i.test(cb.text);
      if (shouldCheck) {
        await page.evaluate((idx) => {
          const el = document.querySelector(`[data-indeed-cb-id="${idx}"]`);
          if (el && !el.checked) el.click();
        }, cb.idx);
      }
    }
  }
}

module.exports = IndeedBot;
