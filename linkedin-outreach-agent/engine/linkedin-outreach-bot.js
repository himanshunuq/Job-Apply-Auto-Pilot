const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');
const { EmailWriter } = require('./email-writer');
const { GmailSender } = require('./gmail-sender');

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

class LinkedInOutreachBot {
  constructor(baseDir, broadcastFn) {
    this.baseDir = baseDir;
    this.broadcast = broadcastFn || (() => {});
    this.configPath = path.join(baseDir, 'config', 'config.json');
    this.dataPath = path.join(baseDir, 'data', 'sent_emails.json');
    this.config = this.loadConfig();
    this.browser = null;

    this.state = {
      running: false,
      paused: false,
      stopRequested: false,
      currentPhase: 'idle',
      scannedPostsCount: 0,
      matchedPostsCount: 0,
      emailsSentSession: 0,
      emailsDraftedSession: 0
    };

    const profilePath = path.resolve(this.baseDir, this.config.profilePath || '../config/profile.json');
    this.emailWriter = new EmailWriter(this.config, profilePath);
    this.gmailSender = new GmailSender((msg) => this.log('info', msg));
    this._ensureDataFile();
  }

  loadConfig() {
    return JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
  }

  saveConfig(nextConfig) {
    this.config = { ...this.config, ...nextConfig };
    fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2));
    const profilePath = path.resolve(this.baseDir, this.config.profilePath || '../config/profile.json');
    this.emailWriter = new EmailWriter(this.config, profilePath);
    return this.config;
  }

  _ensureDataFile() {
    const dir = path.dirname(this.dataPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(this.dataPath)) {
      fs.writeFileSync(this.dataPath, JSON.stringify({ records: [], seenPostKeys: [] }, null, 2));
    }
  }

  loadData() {
    this._ensureDataFile();
    try {
      return JSON.parse(fs.readFileSync(this.dataPath, 'utf8'));
    } catch {
      return { records: [], seenPostKeys: [] };
    }
  }

  saveData(data) {
    this._ensureDataFile();
    fs.writeFileSync(this.dataPath, JSON.stringify(data, null, 2));
  }

  getSentTodayCount() {
    const today = new Date().toISOString().slice(0, 10);
    const data = this.loadData();
    return data.records.filter(r => r.status === 'SENT' && (r.timestamp || '').startsWith(today)).length;
  }

  resolveResumePath() {
    const candidates = this.config.resumePaths || ['./config/resume.pdf', '../config/resume.pdf'];
    for (const rel of candidates) {
      const abs = path.resolve(this.baseDir, rel);
      if (fs.existsSync(abs)) return abs;
    }
    return null;
  }

  log(level, message) {
    const entry = {
      type: 'log',
      level,
      message,
      timestamp: new Date().toISOString()
    };
    console.log(`[OutreachBot][${level.toUpperCase()}] ${message}`);
    this.broadcast(entry);
  }

  emitStatus() {
    this.broadcast({
      type: 'status',
      state: this.state,
      sentToday: this.getSentTodayCount(),
      dailyLimit: this.config.gmail?.dailyLimit || 25
    });
  }

  async isDebugPortOpen() {
    const port = this.config.chrome?.port || 9223;
    const host = this.config.chrome?.host || '127.0.0.1';
    return new Promise((resolve) => {
      const req = http.get(`http://${host}:${port}/json/version`, (res) => {
        resolve(res.statusCode === 200);
      });
      req.on('error', () => resolve(false));
      req.setTimeout(1500, () => {
        req.destroy();
        resolve(false);
      });
    });
  }

  async launchChrome() {
    if (await this.isDebugPortOpen()) {
      return { success: true, message: `Chrome debug port ${this.config.chrome.port} is already active.` };
    }

    const execPath = this.config.chrome?.executablePath || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (!fs.existsSync(execPath)) {
      throw new Error(`Chrome executable not found at: ${execPath}`);
    }

    let profileDir = this.config.chrome?.userDataDir || '~/.linkedin-outreach-chrome-profile';
    if (profileDir.startsWith('~')) {
      profileDir = path.join(os.homedir(), profileDir.slice(1));
    }
    if (!fs.existsSync(profileDir)) {
      fs.mkdirSync(profileDir, { recursive: true });
    }

    const port = this.config.chrome?.port || 9223;
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      'https://www.linkedin.com/feed/',
      'https://mail.google.com/mail/u/0/#inbox'
    ];

    const proc = spawn(execPath, args, { detached: true, stdio: 'ignore' });
    proc.unref();

    for (let i = 0; i < 20; i++) {
      await sleep(500);
      if (await this.isDebugPortOpen()) {
        return { success: true, message: `Chrome launched on port ${port} with LinkedIn & Gmail tabs.` };
      }
    }
    throw new Error(`Chrome launched, but debug port ${port} did not open.`);
  }

  async connectChrome() {
    if (this.browser && this.browser.connected) {
      return this.browser;
    }
    const port = this.config.chrome?.port || 9223;
    const host = this.config.chrome?.host || '127.0.0.1';
    this.browser = await puppeteer.connect({
      browserURL: `http://${host}:${port}`,
      defaultViewport: null
    });
    return this.browser;
  }

  async waitIfPaused() {
    while (this.state.paused && !this.state.stopRequested) {
      await sleep(500);
    }
  }

  async start() {
    if (this.state.running) {
      return { success: false, message: 'Agent is already running.' };
    }

    this.config = this.loadConfig();
    this.state = {
      running: true,
      paused: false,
      stopRequested: false,
      currentPhase: 'connecting',
      scannedPostsCount: 0,
      matchedPostsCount: 0,
      emailsSentSession: 0,
      emailsDraftedSession: 0
    };
    this.emitStatus();

    this._runLoop().catch((err) => {
      this.log('error', `Outreach loop error: ${err.message}`);
      this.state.running = false;
      this.state.currentPhase = 'error';
      this.emitStatus();
    });

    return { success: true, message: 'LinkedIn Outreach Agent started.' };
  }

  pause() {
    if (!this.state.running) return;
    this.state.paused = true;
    this.log('warn', 'Agent paused by user.');
    this.emitStatus();
  }

  resume() {
    if (!this.state.running) return;
    this.state.paused = false;
    this.log('info', 'Agent resumed.');
    this.emitStatus();
  }

  stop() {
    this.state.stopRequested = true;
    this.state.paused = false;
    this.log('warn', 'Stop requested. Finishing current step...');
    this.emitStatus();
  }

  async _runLoop() {
    try {
      const portOpen = await this.isDebugPortOpen();
      if (!portOpen) {
        this.log('info', 'Launching Chrome on port ' + (this.config.chrome?.port || 9223) + '...');
        await this.launchChrome();
      }

      const browser = await this.connectChrome();
      const pages = await browser.pages();
      let liPage = pages.find(p => p.url().includes('linkedin.com'));
      if (!liPage) {
        liPage = await browser.newPage();
        await liPage.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded', timeout: 45000 });
        await sleep(3000);
      }

      // Check LinkedIn login
      if (liPage.url().includes('/login') || liPage.url().includes('/uas/login') || liPage.url().includes('/checkpoint')) {
        this.log('error', 'LinkedIn is not logged in. Please sign into LinkedIn in the Chrome window and restart.');
        this.state.running = false;
        this.state.currentPhase = 'login_required';
        this.emitStatus();
        return;
      }

      const mode = this.config.linkedin?.mode || 'both';

      if ((mode === 'feed' || mode === 'both') && !this.state.stopRequested) {
        this.state.currentPhase = 'scanning_feed';
        this.emitStatus();
        this.log('info', 'Scanning LinkedIn Home Feed with human-like scrolling...');
        await liPage.bringToFront();
        if (!liPage.url().includes('/feed')) {
          await liPage.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded', timeout: 45000 });
          await sleep(3500);
        }
        await this._scrollAndProcess(liPage, this.config.linkedin?.maxFeedScrolls || 30, 'Home Feed');
      }

      if ((mode === 'search' || mode === 'both') && !this.state.stopRequested) {
        const queries = this.config.linkedin?.searchQueries || [];
        for (const query of queries) {
          if (this.state.stopRequested) break;
          if (this._isDailyLimitReached()) break;

          this.state.currentPhase = `searching: ${query}`;
          this.emitStatus();
          this.log('info', `Searching LinkedIn posts for: "${query}"`);

          const searchUrl = `https://www.linkedin.com/search/results/content/?keywords=${encodeURIComponent(query)}&datePosted=%22past-week%22&sortBy=%22date_posted%22`;
          await liPage.bringToFront();
          await liPage.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
          await sleep(3500);

          await this._scrollAndProcess(liPage, this.config.linkedin?.maxPostsPerQuery || 25, `Search: ${query}`);
        }
      }

      this.log('success', `Run complete. Scanned ${this.state.scannedPostsCount} posts, sent ${this.state.emailsSentSession}, drafted ${this.state.emailsDraftedSession}.`);
    } finally {
      this.state.running = false;
      this.state.paused = false;
      this.state.currentPhase = 'idle';
      this.emitStatus();
    }
  }

  _isDailyLimitReached() {
    const limit = this.config.gmail?.dailyLimit || 25;
    const sentToday = this.getSentTodayCount();
    if (sentToday >= limit) {
      this.log('warn', `Daily email limit reached (${sentToday}/${limit}). Stopping outreach.`);
      return true;
    }
    return false;
  }

  async _scrollAndProcess(page, maxScrolls, sourceLabel) {
    const minPx = this.config.linkedin?.scrollStepMinPx || 220;
    const maxPx = this.config.linkedin?.scrollStepMaxPx || 480;
    const minDelay = this.config.linkedin?.scrollDelayMinMs || 2200;
    const maxDelay = this.config.linkedin?.scrollDelayMaxMs || 5200;

    for (let i = 0; i < maxScrolls; i++) {
      await this.waitIfPaused();
      if (this.state.stopRequested || this._isDailyLimitReached()) break;

      await page.bringToFront();

      // 1. Expand "...more" / "See more" on visible posts so full description, email & phone are visible
      const expandedCount = await page.evaluate(() => {
        let clicked = 0;
        const knownSelectors = [
          'button.feed-shared-inline-show-more-text__see-more-less-toggle',
          'span.feed-shared-inline-show-more-text__see-more-less-toggle',
          'button[aria-label*="see more" i]',
          'button[data-testid="expandable-text-button"]',
          'button.see-more',
          '.feed-shared-inline-show-more-text button'
        ];
        const candidates = new Set();
        for (const sel of knownSelectors) {
          document.querySelectorAll(sel).forEach(el => candidates.add(el));
        }
        // Fallback: any button / role="button" whose text is "...more", "…more", "more", "see more"
        document.querySelectorAll('button, span[role="button"], a[role="button"]').forEach(el => {
          const txt = (el.innerText || '').trim();
          if (/^(\.\.\.|…)?\s*(see\s+)?more$/i.test(txt)) {
            candidates.add(el);
          }
        });

        for (const btn of candidates) {
          try {
            if (!btn || btn.hasAttribute('data-outreach-expanded')) continue;
            const rect = btn.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0 && rect.top >= -150 && rect.bottom <= window.innerHeight + 300) {
              btn.setAttribute('data-outreach-expanded', 'true');
              btn.click();
              clicked++;
            }
          } catch {}
        }
        return clicked;
      });

      if (expandedCount > 0) {
        this.log('info', `Expanded ${expandedCount} "...more" post(s) to read full description.`);
        await sleep(900);
      } else {
        await sleep(400);
      }

      // 2. Extract posts currently rendered in DOM (supports 2025/2026 LinkedIn SDUI & classic DOM)
      const posts = await page.evaluate(() => {
        const cardSelectors = [
          'div[role="listitem"]',
          'div[componentkey*="FeedType_"]',
          '.feed-shared-update-v2',
          'div[data-urn*="urn:li:activity:"]',
          'div[data-urn*="urn:li:ugcPost:"]',
          'div[data-view-name="feed-full-update"]',
          'div[role="article"]'
        ];
        const cardSet = new Set();
        for (const sel of cardSelectors) {
          document.querySelectorAll(sel).forEach(el => cardSet.add(el));
        }

        // Deduplicate nested elements: keep only innermost post cards that actually look like a post (contain reaction/comment or >80 chars)
        const allCards = Array.from(cardSet).filter(el => (el.innerText || '').trim().length > 60);
        const leafCards = allCards.filter(el => !allCards.some(other => other !== el && el.contains(other)));

        return leafCards.map((el, idx) => {
          const urn = el.getAttribute('data-urn') || el.getAttribute('data-id') || el.getAttribute('componentkey') || '';
          const menuBtn = el.querySelector('button[aria-label^="Open control menu for post by "]');
          const menuAuthor = menuBtn ? menuBtn.getAttribute('aria-label').replace(/^Open control menu for post by\s*/i, '').trim() : '';

          const authorEl = el.querySelector(
            '.update-components-actor__name span[aria-hidden="true"], .update-components-actor__title span[dir="ltr"], .feed-shared-actor__name, a[href*="/in/"] span[aria-hidden="true"], a[href*="/in/"]'
          );
          const author = (menuAuthor || (authorEl ? authorEl.innerText : '') || '').trim().split('\n')[0];

          const textEl = el.querySelector(
            '.feed-shared-update-v2__description, .update-components-text, .feed-shared-inline-show-more-text, [data-testid="expandable-text-box"]'
          );
          const text = (textEl ? textEl.innerText : el.innerText || '').trim();

          const mailtoEmails = Array.from(el.querySelectorAll('a[href^="mailto:"]'))
            .map(a => (a.getAttribute('href') || '').replace(/^mailto:/i, '').split('?')[0].trim())
            .filter(Boolean);

          const hasUnexpandedMore = Array.from(el.querySelectorAll('button, span[role="button"]')).some(b => {
            const t = (b.innerText || '').trim();
            return /^(\.\.\.|…)?\s*(see\s+)?more$/i.test(t) && !b.hasAttribute('data-outreach-expanded');
          });

          const key = urn || (author + '::' + text.slice(0, 120));
          el.setAttribute('data-outreach-key', key);
          return { urn, author, text, mailtoEmails, hasUnexpandedMore, key };
        }).filter(p => p.text && p.text.length > 40);
      });

      this.log('info', `[${sourceLabel}] Scroll ${i + 1}/${maxScrolls} — ${posts.length} post(s) visible on screen.`);

      const data = this.loadData();
      const seenSet = new Set(data.seenPostKeys || []);
      const emailedSet = new Set((data.records || []).map(r => r.to.toLowerCase()));

      for (const post of posts) {
        if (this.state.stopRequested || this._isDailyLimitReached()) break;
        await this.waitIfPaused();

        if (seenSet.has(post.key)) continue;
        // If post still has an unexpanded "...more" button, skip marking seen until expanded on next scroll
        if (!post.hasUnexpandedMore) {
          seenSet.add(post.key);
        }
        this.state.scannedPostsCount++;
        this.emitStatus();

        const evaluation = await this.emailWriter.evaluateAndDraft(post);
        if (!evaluation.relevant) {
          const snippet = post.text.replace(/\s+/g, ' ').slice(0, 65);
          const contactNote = (evaluation.phones && evaluation.phones.length > 0 && evaluation.emails.length === 0)
            ? ` (phone found: ${evaluation.phones[0]}, no email)`
            : '';
          this.log('info', `Skipped [${post.author || 'Post'}]: "${snippet}..." → ${evaluation.reason}${contactNote}`);
          continue;
        }

        // Relevant & genuine post! Like the post and Follow the author
        const engagement = await this._engageWithPost(page, post.key);
        if (engagement.liked || engagement.followed) {
          this.log('success', `Engaged with ${post.author || 'author'}: ${engagement.liked ? 'Liked post' : ''}${engagement.liked && engagement.followed ? ' & ' : ''}${engagement.followed ? 'Followed' : ''}`);
        }

        const recipient = (evaluation.to || '').toLowerCase();
        if (!recipient) continue;

        if (emailedSet.has(recipient)) {
          this.log('info', `Skipping ${recipient} (already contacted previously).`);
          continue;
        }

        this.state.matchedPostsCount++;
        this.log('info', `[${sourceLabel}] Match! Role: "${evaluation.role}" | Email: ${recipient} | Author: ${post.author || 'Unknown'}`);

        const attachEnabled = this.config.gmail?.attachResume !== false;
        const resumePath = attachEnabled ? this.resolveResumePath() : null;
        if (attachEnabled && !resumePath) {
          this.log('error', `Cannot send email to ${recipient}: Resume PDF not found! Please save your CV as /Users/himanshushekhar/Naukari/Auto-Apply/config/resume.pdf`);
          this.state.stopRequested = true;
          break;
        }
        const autoSend = this.config.gmail?.autoSend !== false;

        const sendResult = await this.gmailSender.sendEmail(this.browser, {
          to: recipient,
          subject: evaluation.subject,
          body: evaluation.body,
          resumePath,
          autoSend
        });

        if (!sendResult.success) {
          this.log('error', `Gmail failed for ${recipient}: ${sendResult.message}`);
          if (sendResult.status === 'LOGIN_REQUIRED') {
            this.state.stopRequested = true;
            break;
          }
          continue;
        }

        const record = {
          id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
          to: recipient,
          author: post.author || 'Unknown',
          role: evaluation.role,
          company: evaluation.company || '',
          subject: evaluation.subject,
          body: evaluation.body,
          attachedResume: Boolean(sendResult.attached),
          liked: Boolean(engagement.liked),
          followed: Boolean(engagement.followed),
          status: sendResult.status,
          source: sourceLabel,
          postSnippet: post.text.slice(0, 220),
          timestamp: new Date().toISOString()
        };

        data.records.unshift(record);
        emailedSet.add(recipient);

        if (sendResult.status === 'SENT') {
          this.state.emailsSentSession++;
          this.log('success', `Email SENT to ${recipient} (${evaluation.role})`);
        } else {
          this.state.emailsDraftedSession++;
          this.log('info', `Email DRAFTED in Gmail for ${recipient} (${evaluation.role})`);
        }

        this.broadcast({ type: 'record', record });
        this.emitStatus();

        // Save progress immediately after each email
        data.seenPostKeys = Array.from(seenSet).slice(-2000);
        this.saveData(data);

        await sleep(this.config.gmail?.delayBetweenEmailsMs || 8000);
      }

      // Persist seen posts even if no emails matched on this scroll
      data.seenPostKeys = Array.from(seenSet).slice(-2000);
      this.saveData(data);

      // Human-like smooth scroll down (real mouse wheel + scrollable container fallback)
      const step = randInt(minPx, maxPx);
      try {
        await page.mouse.move(randInt(350, 700), randInt(250, 500));
        const chunks = randInt(3, 5);
        const perChunk = Math.round(step / chunks);
        for (let c = 0; c < chunks; c++) {
          await page.mouse.wheel({ deltaY: perChunk });
          await sleep(randInt(90, 180));
        }
      } catch {}

      await page.evaluate((y) => {
        const before = window.scrollY || document.documentElement.scrollTop || 0;
        window.scrollBy({ top: y, behavior: 'smooth' });
        // If window didn't scroll (nested scroll container on LinkedIn), scroll main/scaffold container
        setTimeout(() => {
          const after = window.scrollY || document.documentElement.scrollTop || 0;
          if (Math.abs(after - before) < 5) {
            const scrollables = Array.from(document.querySelectorAll('main, .scaffold-layout__main, div[class*="scaffold"]'))
              .filter(el => el.scrollHeight > el.clientHeight + 50);
            for (const el of scrollables) {
              el.scrollBy({ top: y, behavior: 'smooth' });
            }
          }
        }, 120);
      }, step);

      const waitMs = randInt(minDelay, maxDelay);
      await sleep(waitMs);
    }
  }

  /**
   * Likes a relevant post and follows its author (without unliking/unfollowing if already done).
   */
  async _engageWithPost(page, postKey) {
    try {
      await page.bringToFront();
      const result = await page.evaluate((key) => {
        const cards = Array.from(document.querySelectorAll('[data-outreach-key]'));
        const card = cards.find(el => el.getAttribute('data-outreach-key') === key);
        if (!card) return { liked: false, followed: false };

        let liked = false;
        let followed = false;

        // 1. Like button (2025/2026 SDUI + classic LinkedIn)
        const likeBtn = card.querySelector(
          'button[aria-label="Reaction button state: no reaction"], button[aria-label*="no reaction" i], button[aria-label*="React Like" i]:not([aria-pressed="true"]), button.react-button__trigger:not([aria-pressed="true"])'
        );
        if (likeBtn) {
          try {
            likeBtn.scrollIntoView({ block: 'center', behavior: 'smooth' });
            likeBtn.click();
            liked = true;
          } catch {}
        }

        // 2. Follow button (only if currently "Follow", not "Following")
        const followBtns = Array.from(card.querySelectorAll('button'));
        const followBtn = followBtns.find(b => {
          const txt = (b.innerText || '').trim();
          const aria = (b.getAttribute('aria-label') || '').trim();
          const pressed = b.getAttribute('aria-pressed');
          return (txt === 'Follow' || /^Follow\s+/i.test(aria)) && pressed !== 'true' && !/Following/i.test(txt);
        });
        if (followBtn) {
          try {
            followBtn.click();
            followed = true;
          } catch {}
        }

        return { liked, followed };
      }, postKey);

      if (result.liked || result.followed) {
        await sleep(randInt(700, 1400));
      }
      return result;
    } catch {
      return { liked: false, followed: false };
    }
  }
}

module.exports = { LinkedInOutreachBot };
