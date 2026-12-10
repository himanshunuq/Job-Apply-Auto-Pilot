const fs = require('fs');
const path = require('path');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_REGEX = /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3,5}\)?[\s.-]?)?\d{3,5}[\s.-]?\d{4,5}/g;
const IGNORED_EMAIL_DOMAINS = [
  'example.com', 'test.com', 'linkedin.com', 'sentry.io', 'wixpress.com',
  'domain.com', 'email.com', 'yourcompany.com'
];

const HIRING_INTENT_REGEX = /\b(hiring|looking\s+for|opening|openings|opportunity|opportunities|vacancy|vacancies|apply|send|share|drop|reach\s+out|interested|dm\s+|mail\s+|email\s+|resume|cv|position|role|immediate\s+joiner)\b/i;

const RELEVANT_SKILL_REGEX = /\b(react\s*native|react\.?js|reactjs|react|mobile\s*(?:app|application)?\s*developer|app\s*developer|android|ios|typescript|javascript|frontend|front-end|front\s*end|full\s*stack|mern|node\.?js|nodejs|express\.?js|ui\s*developer|web\s*developer|software\s*engineer|software\s*developer|sde)\b/i;

const SENIOR_EXCLUDE_REGEX = /\b(principal|staff\s+engineer|vp\s+of|director\s+of|head\s+of\s+engineering|engineering\s+manager)\b|\b(?:8|9|10|11|12|15)\s*\+?\s*(?:years|yrs)\b/i;

/**
 * Extracts valid candidate-facing recruiter emails from post text.
 */
function extractEmails(text, extraEmails = []) {
  const combined = [text || '', ...(extraEmails || [])].join(' ');
  const matches = combined.match(EMAIL_REGEX) || [];
  const unique = new Set();
  for (const raw of matches) {
    const email = raw.toLowerCase().replace(/[.,;:!?]+$/, '');
    const domain = email.split('@')[1] || '';
    if (
      !email.startsWith('noreply') &&
      !email.startsWith('no-reply') &&
      !IGNORED_EMAIL_DOMAINS.some(d => domain === d || domain.endsWith('.' + d)) &&
      !/\.(png|jpg|jpeg|gif|svg|webp)$/i.test(email)
    ) {
      unique.add(email);
    }
  }
  return Array.from(unique);
}

/**
 * Extracts phone numbers from post text (e.g., +91 9876543210).
 */
function extractPhones(text) {
  if (!text) return [];
  const matches = text.match(PHONE_REGEX) || [];
  const unique = new Set();
  for (const raw of matches) {
    const digits = raw.replace(/\D/g, '');
    if (digits.length >= 10 && digits.length <= 13) {
      unique.add(raw.trim());
    }
  }
  return Array.from(unique);
}

/**
 * Fast heuristic pre-check before calling Gemini AI.
 */
function preFilterPost(text, extraEmails = []) {
  const emails = extractEmails(text, extraEmails);
  if (emails.length === 0) {
    return { pass: false, emails: [], reason: 'No email address in post' };
  }
  if (!HIRING_INTENT_REGEX.test(text)) {
    return { pass: false, emails, reason: 'No hiring/apply intent detected' };
  }
  if (!RELEVANT_SKILL_REGEX.test(text)) {
    return { pass: false, emails, reason: 'No relevant mobile/frontend/JS skills mentioned' };
  }
  if (SENIOR_EXCLUDE_REGEX.test(text)) {
    return { pass: false, emails, reason: 'Senior/leadership role (8+ yrs / Principal / Director)' };
  }
  return { pass: true, emails, reason: 'Passed heuristic filter' };
}

class EmailWriter {
  constructor(config, profilePath) {
    this.config = config;
    this.profilePath = profilePath;
    this.model = null;
    this._initAI();
  }

  _initAI() {
    const apiKey = this.config?.ai?.apiKey;
    if (!apiKey || apiKey.includes('YOUR_')) {
      this.model = null;
      return;
    }
    try {
      const genAI = new GoogleGenerativeAI(apiKey);
      this.model = genAI.getGenerativeModel({ model: this.config?.ai?.model || 'gemini-2.5-flash' });
    } catch (e) {
      console.warn('[EmailWriter] Failed to initialize Gemini AI:', e.message);
      this.model = null;
    }
  }

  loadProfile() {
    try {
      return JSON.parse(fs.readFileSync(this.profilePath, 'utf8'));
    } catch {
      return {
        personal: {
          fullName: 'Himanshu Shekhar',
          email: 'himanshushekharjh@gmail.com',
          phone: '+91 8340358451',
          location: 'Bengaluru, Karnataka, India'
        },
        career: {
          primaryRole: 'React Native Mobile Developer',
          totalYearsExperience: 2,
          currentCompany: 'Tech Mahindra',
          currentDesignation: 'Associate Software Engineer',
          currentlyServingNotice: true,
          noticePeriodDescription: 'Currently serving notice period'
        }
      };
    }
  }

  /**
   * Evaluates a LinkedIn post and crafts a tailored cold email if relevant.
   */
  async evaluateAndDraft(post) {
    const pre = preFilterPost(post.text, post.mailtoEmails || []);
    const phones = extractPhones(post.text);
    if (!pre.pass) {
      return { relevant: false, emails: pre.emails, phones, reason: pre.reason };
    }

    const profile = this.loadProfile();
    const targetEmail = pre.emails[0];

    if (this.model) {
      try {
        const prompt = `You are helping ${profile.personal.fullName} write a short, natural email to a recruiter on LinkedIn.
First decide if this post is a real job match for the candidate, and if yes, write a simple, human-sounding email.

CANDIDATE INFO:
- Name: ${profile.personal.fullName}
- Role: ${profile.career.primaryRole} (2 years experience at Tech Mahindra, client GE Vernova)
- Skills: React Native, React.js, TypeScript, JavaScript, Redux Toolkit, Context API, Node.js, Express.js, MongoDB, Realm DB, MMKV, Jest
- Notice Period: ${profile.career.currentlyServingNotice ? 'Currently serving notice period (can join early)' : profile.career.noticePeriodDescription}
- Location: Bengaluru (open to Pan India & Remote)
- Phone: ${profile.personal.phone}

POST AUTHOR: ${post.author || 'Hiring Team'}
POST TEXT:
"""
${post.text.slice(0, 2200)}
"""

TARGET EMAIL: ${targetEmail}

STRICT TONE & STYLE RULES:
1. Sound like a real person typing a quick, polite email — NOT like an AI!
2. Use simple, everyday English. Keep it short (75–115 words max).
3. BANNED AI PHRASES: Do NOT use words/phrases like "I came across", "aligns with your team's needs", "leverage", "delighted", "thrilled", "spearheaded", "proven track record", "dynamic", "synergy", "passionate about".
4. Mention: 2 years of experience at Tech Mahindra building React Native / React.js apps (pick the tech that matches the post), that you're currently serving notice period, and that your resume is attached.
5. Mark relevant=false if the role requires 4+ years experience, or is purely Java/Python/SAP/QA/Non-Tech/Sales.
6. Return ONLY valid JSON:
{
  "relevant": true | false,
  "reason": "short 1-line explanation",
  "role": "extracted job title",
  "company": "extracted company name or empty string",
  "subject": "simple natural subject line",
  "body": "plain text email body"
}`;

        const result = await this.model.generateContent(prompt);
        const raw = result.response.text().trim();
        const jsonMatch = raw.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          return {
            relevant: Boolean(parsed.relevant),
            reason: parsed.reason || 'Evaluated by Gemini AI',
            role: parsed.role || 'Software Developer',
            company: parsed.company || '',
            to: targetEmail,
            allEmails: pre.emails,
            phones,
            subject: parsed.subject || `Application for ${parsed.role || 'React Native / Frontend Developer'} - ${profile.personal.fullName}`,
            body: parsed.body || this._fallbackBody(profile, post, parsed.role)
          };
        }
      } catch (err) {
        console.warn('[EmailWriter] Gemini AI failed, using deterministic fallback:', err.message);
      }
    }

    // Deterministic fallback
    const inferredRole = this._inferRole(post.text);
    return {
      relevant: true,
      reason: 'Matched via keyword & email heuristics (fallback template)',
      role: inferredRole,
      company: '',
      to: targetEmail,
      allEmails: pre.emails,
      phones,
      subject: `Application for ${inferredRole} (2 Yrs Exp | Serving Notice) - ${profile.personal.fullName}`,
      body: this._fallbackBody(profile, post, inferredRole)
    };
  }

  _inferRole(text) {
    if (/react\s*native/i.test(text)) return 'React Native Developer';
    if (/mobile\s*(?:app|application)?\s*developer/i.test(text)) return 'Mobile App Developer';
    if (/react\.?js|reactjs/i.test(text)) return 'React.js Developer';
    if (/front\s*-?\s*end/i.test(text)) return 'Frontend Developer';
    if (/full\s*stack/i.test(text)) return 'Full Stack Developer';
    return 'Software Developer';
  }

  _fallbackBody(profile, post, role) {
    const firstName = (post.author || '').split(' ')[0];
    const greeting = firstName && firstName.length > 1 ? `Hi ${firstName},` : 'Hi,';
    const noticeNote = profile.career.currentlyServingNotice
      ? "I'm currently serving my notice period, so I can join early."
      : `My notice period is ${profile.career.noticePeriodDescription || 'negotiable'}.`;

    return `${greeting}

Saw your post about the ${role || 'Developer'} opening and wanted to apply.

I'm working at ${profile.career.currentCompany} with ${profile.career.totalYearsExperience} years of experience building React Native and React.js apps using TypeScript, Redux Toolkit, and Node.js. ${noticeNote}

I've attached my resume here. Please let me know if we can connect for a quick call.

Thanks,
${profile.personal.fullName}
${profile.personal.phone}`;
  }
}

module.exports = { EmailWriter, extractEmails, extractPhones, preFilterPost };
