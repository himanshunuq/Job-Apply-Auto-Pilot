const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { extractEmails, preFilterPost, EmailWriter } = require('../engine/email-writer');

describe('LinkedIn Outreach Agent - Email Extraction & Filtering', () => {
  test('extractEmails extracts valid recruiter email and ignores false positives', () => {
    const text = 'We are hiring a React Native Developer! Send your resume to careers@acmetech.in. Ignore noreply@linkedin.com or hero@2x.png.';
    const emails = extractEmails(text);
    assert.deepEqual(emails, ['careers@acmetech.in']);
  });

  test('preFilterPost accepts relevant React Native hiring post with email', () => {
    const post = 'Hiring React Native Developer (1-3 years exp) in Bengaluru. Tech stack: TypeScript, Redux Toolkit, REST APIs. Share your CV at talent@startuphub.io';
    const res = preFilterPost(post);
    assert.equal(res.pass, true);
    assert.deepEqual(res.emails, ['talent@startuphub.io']);
  });

  test('preFilterPost rejects posts without email or without hiring intent', () => {
    assert.equal(preFilterPost('Great React Native conference today!').pass, false);
    assert.equal(preFilterPost('Hiring Principal Architect 12+ years experience. Email hr@corp.com').pass, false);
    assert.equal(preFilterPost('Hiring SAP ABAP Consultant. Send CV to hr@corp.com').pass, false);
  });

  test('EmailWriter fallback drafts tailored cold email with Himanshu profile', async () => {
    const writer = new EmailWriter(
      { ai: { apiKey: '' } },
      path.resolve(__dirname, '..', '..', 'config', 'profile.json')
    );
    const result = await writer.evaluateAndDraft({
      author: 'Priya Sharma',
      text: 'We are hiring a React Native Developer with 2 years experience! Send your resume to priya.hr@techcorp.in'
    });

    assert.equal(result.relevant, true);
    assert.equal(result.to, 'priya.hr@techcorp.in');
    assert.ok(result.subject.includes('Himanshu Shekhar'));
    assert.ok(result.body.includes('Hi Priya,'));
    assert.ok(result.body.includes('React Native'));
    assert.ok(result.body.includes('notice period'));
  });
});
