const fs = require('fs');
const path = require('path');

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

class GmailSender {
  constructor(logFn = console.log) {
    this.log = logFn;
  }

  /**
   * Finds an existing Gmail tab or opens one.
   */
  async ensureGmailPage(browser) {
    const pages = await browser.pages();
    let gmailPage = pages.find(p => {
      try {
        return p.url().includes('mail.google.com');
      } catch {
        return false;
      }
    });

    if (!gmailPage) {
      gmailPage = await browser.newPage();
      await gmailPage.goto('https://mail.google.com/mail/u/0/#inbox', {
        waitUntil: 'domcontentloaded',
        timeout: 45000
      });
      await sleep(3000);
    }

    const url = gmailPage.url();
    if (url.includes('accounts.google.com') || url.includes('workspace.google.com')) {
      return { ready: false, reason: 'LOGIN_REQUIRED', page: gmailPage };
    }

    return { ready: true, page: gmailPage };
  }

  /**
   * Composes and optionally sends an email via the open Gmail web UI.
   */
  async sendEmail(browser, { to, subject, body, resumePath, autoSend = true }) {
    const { ready, reason, page } = await this.ensureGmailPage(browser);
    if (!ready) {
      return { success: false, status: reason, message: 'Please log into Gmail in the Chrome window first.' };
    }

    await page.bringToFront();
    await sleep(800);

    // 1. Click Compose button
    const composeClicked = await page.evaluate(() => {
      const candidates = [
        document.querySelector('div[gh="cm"]'),
        ...Array.from(document.querySelectorAll('div[role="button"], button')).filter(
          el => /^compose$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim())
        )
      ].filter(Boolean);
      if (candidates.length > 0) {
        candidates[0].click();
        return true;
      }
      return false;
    });

    if (!composeClicked) {
      return { success: false, status: 'COMPOSE_NOT_FOUND', message: 'Could not locate Gmail Compose button.' };
    }

    await sleep(1500);

    const findVisible = async (selector) => {
      const handles = await page.$$(selector);
      for (let i = handles.length - 1; i >= 0; i--) {
        const isVis = await handles[i].evaluate(el => {
          const r = el.getBoundingClientRect();
          return el.offsetParent !== null && r.width > 0 && r.height > 0;
        });
        if (isVis) return handles[i];
      }
      return handles[handles.length - 1] || null;
    };

    // 2. Fill "To" field (pick visible input inside active compose dialog)
    const toSelector = 'input[aria-label="To recipients"], input[peoplekit-id], textarea[name="to"], input[name="to"]';
    await page.waitForSelector(toSelector, { visible: true, timeout: 10000 });
    const toInput = await findVisible(toSelector);
    if (!toInput) {
      return { success: false, status: 'TO_INPUT_NOT_FOUND', message: 'Could not locate visible To field in Gmail compose.' };
    }
    await toInput.evaluate(el => el.focus());
    await toInput.click().catch(() => {});
    await toInput.type(to, { delay: 35 });
    await page.keyboard.press('Enter');
    await sleep(600);

    // 3. Fill "Subject" field
    const subjectSelector = 'input[name="subjectbox"]';
    await page.waitForSelector(subjectSelector, { visible: true, timeout: 8000 });
    const subjectInput = await findVisible(subjectSelector);
    await subjectInput.evaluate(el => el.focus());
    await subjectInput.click().catch(() => {});
    await subjectInput.type(subject, { delay: 20 });
    await sleep(400);

    // 4. Fill "Body" field
    const bodySelector = 'div[aria-label="Message Body"][contenteditable="true"], div[role="textbox"][aria-label*="Body"]';
    await page.waitForSelector(bodySelector, { visible: true, timeout: 8000 });
    const bodyEl = await findVisible(bodySelector);
    await bodyEl.evaluate(el => el.focus());
    await bodyEl.click().catch(() => {});
    await page.evaluate((el, text) => {
      el.focus();
      document.execCommand('insertText', false, text);
    }, bodyEl, body);
    await sleep(600);

    // 5. Attach Resume PDF if configured & exists
    let attached = false;
    if (resumePath && fs.existsSync(resumePath)) {
      const absPath = path.resolve(resumePath);
      try {
        // Prefer clicking Gmail's Attach files paperclip via waitForFileChooser
        const attachBtn = await findVisible('div[command="Files"], div[aria-label="Attach files"], div[data-tooltip="Attach files"]');
        if (attachBtn) {
          const [fileChooser] = await Promise.all([
            page.waitForFileChooser({ timeout: 5000 }),
            attachBtn.click()
          ]);
          await fileChooser.accept([absPath]);
          attached = true;
        } else {
          const fileInputs = await page.$$('input[type="file"][name="Filedata"], input[type="file"]');
          if (fileInputs.length > 0) {
            await fileInputs[fileInputs.length - 1].uploadFile(absPath);
            attached = true;
          }
        }
      } catch (attachErr) {
        // Fallback: direct input[type="file"] upload
        const fileInputs = await page.$$('input[type="file"][name="Filedata"], input[type="file"]');
        if (fileInputs.length > 0) {
          await fileInputs[fileInputs.length - 1].uploadFile(absPath);
          attached = true;
        } else {
          this.log(`Warning: Could not attach resume (${attachErr.message}).`);
        }
      }

      if (attached) {
        this.log(`Uploading resume: ${path.basename(absPath)}...`);
        // Wait for attachment chip to finish uploading (up to 15s)
        const startWait = Date.now();
        while (Date.now() - startWait < 15000) {
          const uploadDone = await page.evaluate(() => {
            const hasChip = Boolean(document.querySelector('div[aria-label*="Remove attachment" i], div[aria-label*="Press delete to remove" i], a[aria-label*=".pdf" i]'));
            const stillUploading = Boolean(document.querySelector('div[role="progressbar"]'));
            return hasChip && !stillUploading;
          });
          if (uploadDone) break;
          await sleep(600);
        }
        await sleep(800);
        this.log(`Resume attached: ${path.basename(absPath)}`);
      }
    } else if (resumePath) {
      this.log(`Warning: Resume file not found at ${resumePath}. Please save your CV as config/resume.pdf.`);
    }

    if (!autoSend) {
      this.log(`Draft created in Gmail for ${to} (Auto-Send is OFF).`);
      return { success: true, status: 'DRAFTED', attached };
    }

    // 6. Click Send button
    const sent = await page.evaluate(() => {
      const sendBtn = Array.from(document.querySelectorAll('div[role="button"], button')).find(el => {
        const label = (el.getAttribute('aria-label') || el.innerText || '').trim();
        return /^Send(\s*\(.*\))?$/i.test(label) && el.offsetParent !== null;
      });
      if (sendBtn) {
        sendBtn.click();
        return true;
      }
      return false;
    });

    if (!sent) {
      // Fallback shortcut Cmd+Enter on macOS / Ctrl+Enter on others
      if (process.platform === 'darwin') {
        await page.keyboard.down('Meta');
        await page.keyboard.press('Enter');
        await page.keyboard.up('Meta');
      } else {
        await page.keyboard.down('Control');
        await page.keyboard.press('Enter');
        await page.keyboard.up('Control');
      }
    }

    await sleep(2000);
    return { success: true, status: 'SENT', attached };
  }
}

module.exports = { GmailSender };
