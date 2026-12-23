/**
 * Email Service - AWS SES Integration
 * Handles email sending with attachments for scheduled reports
 *
 * Architecture:
 * - SES resources are in org/master account (same account as credentials)
 * - Uses base credentials directly (no role assumption needed)
 * - ECS app runs in deployment account but credentials are for org account with SES
 */

import { SendRawEmailCommand } from '@aws-sdk/client-ses'
import { getSESClient } from '../lib/aws-client-factory'
import { getConfigValue } from './site-config'
import type { TemplateContext } from '../../shared/types/email-templates'
import type { EmailDeliveryRecipient, EmailDeliveryDetails } from '../../shared/types/scheduled-reports'
import { logger } from './logger'

interface EmailAttachment {
  filename: string
  content: Buffer
  contentType: string
}

interface SendEmailOptions {
  to: string[]
  subject: string
  html: string
  text?: string
  attachments?: EmailAttachment[]
  replyTo?: string
}

/**
 * Get SES configuration from site config with env var fallback
 */
async function getSESConfig() {
  const region = (await getConfigValue<string>('email.ses.region')) || process.env.AWS_SES_REGION || process.env.AWS_GOVCLOUD_REGION || 'us-gov-west-1'
  const fromEmail = (await getConfigValue<string>('email.ses.fromEmail')) || process.env.AWS_SES_FROM_EMAIL || 'aws-ghost@gd-ms.com'
  const fromName = (await getConfigValue<string>('email.ses.fromName')) || process.env.AWS_SES_FROM_NAME || 'GHOST AWS Dashboard'
  const replyTo = (await getConfigValue<string>('email.ses.replyTo')) || process.env.AWS_SES_REPLY_TO || 'aws-ghost@gd-ms.com'
  const configSet = (await getConfigValue<string>('email.ses.configurationSet')) || process.env.AWS_SES_CONFIGURATION_SET || ''

  return { region, fromEmail, fromName, replyTo, configSet }
}

/**
 * Escape text for interpolation into HTML email bodies
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Encode a header value per RFC 2047 when it is not plain ASCII. Raw UTF-8
 * (e.g. the em dash in digest subjects) is not valid in a MIME header, and
 * stripping CR/LF stops a report name from injecting extra headers.
 */
export function encodeMimeHeader(value: string): string {
  const singleLine = value.replace(/[\r\n]+/g, ' ')
  if (/^[\x20-\x7e]*$/.test(singleLine)) return singleLine
  return `=?UTF-8?B?${Buffer.from(singleLine, 'utf8').toString('base64')}?=`
}

/** Base64 body wrapped at 76 characters, as MIME requires */
function toBase64Lines(content: string | Buffer): string {
  const base64 = (typeof content === 'string' ? Buffer.from(content, 'utf8') : content).toString('base64')
  return base64.replace(/.{1,76}/g, '$&\r\n').trimEnd()
}

/**
 * Render email template with variable substitution
 * Supports basic conditionals: {{#if variable}}...{{/if}}
 */
export function renderTemplate(template: string, context: TemplateContext): string {
  let rendered = template

  // Handle conditionals {{#if variable}}...{{/if}}
  const conditionalRegex = /{{#if\s+(\w+)}}([\s\S]*?){{\/if}}/g
  rendered = rendered.replace(conditionalRegex, (match, varName, content) => {
    const value = context[varName]
    // Show content if variable is truthy and not an empty string
    return (value && String(value).trim() !== '') ? content : ''
  })

  // Replace {{variable}} with values from context. A replacer function keeps
  // "$&" or "$1" in a value (e.g. a report name) from being expanded.
  for (const [key, value] of Object.entries(context)) {
    const regex = new RegExp(`{{${key}}}`, 'g')
    rendered = rendered.replace(regex, () => String(value ?? ''))
  }

  // Clean up any remaining unreplaced variables
  rendered = rendered.replace(/{{[^}]+}}/g, '')

  return rendered
}

/**
 * Build MIME email message with attachments
 */
async function buildMimeMessage(options: SendEmailOptions): Promise<string> {
  const config = await getSESConfig()
  const boundary = `----=_Part_${Date.now()}_${Math.random().toString(36).substring(7)}`
  const altBoundary = `----=_Part_Alt_${Date.now()}_${Math.random().toString(36).substring(7)}`

  const headers = [
    `From: ${encodeMimeHeader(config.fromName)} <${config.fromEmail}>`,
    `To: ${options.to.join(', ')}`,
    `Reply-To: ${options.replyTo || config.replyTo}`,
    `Subject: ${encodeMimeHeader(options.subject)}`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/mixed; boundary="${boundary}"`
  ]

  // Only add configuration set header if one is configured
  if (config.configSet) {
    headers.push(`X-SES-CONFIGURATION-SET: ${config.configSet}`)
  }

  let message = [
    ...headers,
    '',
    `--${boundary}`,
    `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
    '',
  ].join('\r\n')

  // Text part
  if (options.text) {
    message += [
      `--${altBoundary}`,
      `Content-Type: text/plain; charset=UTF-8`,
      `Content-Transfer-Encoding: base64`,
      '',
      toBase64Lines(options.text),
      ''
    ].join('\r\n')
  }

  // HTML part
  message += [
    `--${altBoundary}`,
    `Content-Type: text/html; charset=UTF-8`,
    `Content-Transfer-Encoding: base64`,
    '',
    toBase64Lines(options.html),
    '',
    `--${altBoundary}--`,
    ''
  ].join('\r\n')

  // Attachments
  if (options.attachments && options.attachments.length > 0) {
    for (const attachment of options.attachments) {
      const filename = encodeMimeHeader(attachment.filename.replace(/["\\]/g, '_'))

      message += [
        `--${boundary}`,
        `Content-Type: ${attachment.contentType}; name="${filename}"`,
        `Content-Disposition: attachment; filename="${filename}"`,
        `Content-Transfer-Encoding: base64`,
        '',
        toBase64Lines(attachment.content),
        ''
      ].join('\r\n')
    }
  }

  message += `--${boundary}--`

  return message
}

/**
 * Send email via AWS SES
 */
export async function sendEmail(options: SendEmailOptions): Promise<{
  success: boolean
  messageId?: string
  error?: string
}> {
  try {
    // Get SES configuration
    const config = await getSESConfig()

    // Get SES client using base credentials (SES is in same account as credentials)
    const client = await getSESClient('govcloud', config.region)
    const mimeMessage = await buildMimeMessage(options)

    const command = new SendRawEmailCommand({
      RawMessage: {
        Data: Buffer.from(mimeMessage)
      },
      Source: `${config.fromName} <${config.fromEmail}>`,
      Destinations: options.to
    })

    const response = await client.send(command)

    logger.info('Email sent successfully:', {
      messageId: response.MessageId,
      recipients: options.to.length
    })

    return {
      success: true,
      messageId: response.MessageId
    }
  } catch (error: any) {
    logger.error('Failed to send email:', error)
    return {
      success: false,
      error: error.message || 'Failed to send email'
    }
  }
}

/**
 * Send report email with attachment
 * Returns detailed delivery information including email content and per-recipient status
 */
export async function sendReportEmail(
  recipients: string[],
  subject: string,
  htmlBody: string,
  reportBuffer: Buffer,
  reportFilename: string,
  reportFormat: 'pdf' | 'xlsx' | 'csv' | 'json'
): Promise<{
  success: boolean
  error?: string
  deliveryDetails?: EmailDeliveryDetails
}> {
  const contentTypeMap = {
    pdf: 'application/pdf',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    csv: 'text/csv',
    json: 'application/json'
  }

  const timestamp = new Date().toISOString()

  try {
    // SES rejects a message with more than 50 destinations, which failed the
    // whole report for a long recipient list. Send in batches and record each
    // recipient's own result.
    const deliveryRecipients: EmailDeliveryRecipient[] = []
    const messageIds: string[] = []
    const errors: string[] = []

    for (const batch of chunkRecipients(recipients)) {
      const result = await sendEmail({
        to: batch,
        subject,
        html: htmlBody,
        text: stripHtml(htmlBody),
        attachments: [
          {
            filename: reportFilename,
            content: reportBuffer,
            contentType: contentTypeMap[reportFormat]
          }
        ]
      })

      if (result.messageId) messageIds.push(result.messageId)
      if (!result.success) errors.push(result.error || 'Failed to send email')

      for (const email of batch) {
        deliveryRecipients.push({
          email,
          status: result.success ? 'sent' : 'failed',
          messageId: result.messageId,
          error: result.success ? undefined : result.error,
          timestamp
        })
      }
    }

    const totalSent = deliveryRecipients.filter(r => r.status === 'sent').length
    const totalFailed = deliveryRecipients.length - totalSent

    const deliveryDetails: EmailDeliveryDetails = {
      subject,
      bodyPreview: stripHtml(htmlBody).substring(0, 500),
      htmlBody,
      recipients: deliveryRecipients,
      totalSent,
      totalFailed,
      sesMessageId: messageIds[0]
    }

    const success = totalFailed === 0
    return {
      success,
      error: success
        ? undefined
        : totalSent > 0
          ? `Sent to ${totalSent} of ${recipients.length} recipients: ${errors[0]}`
          : errors[0],
      deliveryDetails
    }
  } catch (error: any) {
    logger.error('Error sending report email:', error)

    // Even on error, return delivery details showing failure
    const deliveryRecipients: EmailDeliveryRecipient[] = recipients.map(email => ({
      email,
      status: 'failed' as const,
      error: error.message,
      timestamp
    }))

    return {
      success: false,
      error: error.message,
      deliveryDetails: {
        subject,
        bodyPreview: stripHtml(htmlBody).substring(0, 500),
        htmlBody,
        recipients: deliveryRecipients,
        totalSent: 0,
        totalFailed: recipients.length
      }
    }
  }
}

/** SES SendRawEmail accepts at most 50 destinations per message */
export const SES_MAX_DESTINATIONS = 50

/** Split a recipient list into SES-sized batches */
export function chunkRecipients(recipients: string[], size: number = SES_MAX_DESTINATIONS): string[][] {
  const batches: string[][] = []
  for (let i = 0; i < recipients.length; i += size) {
    batches.push(recipients.slice(i, i + size))
  }
  return batches
}

/**
 * Strip HTML tags for plain text version
 */
export function stripHtml(html: string): string {
  // [\s\S] rather than . so a multi-line <style> block (the usual shape)
  // is removed instead of leaking CSS into the plain-text part
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Validate email address format
 */
export function validateEmail(email: string): boolean {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
  return emailRegex.test(email)
}

/**
 * Validate multiple email addresses
 */
export function validateEmails(emails: string[]): { valid: boolean; errors: string[] } {
  const errors: string[] = []

  for (const email of emails) {
    if (!validateEmail(email)) {
      errors.push(`Invalid email format: ${email}`)
    }
  }

  return {
    valid: errors.length === 0,
    errors
  }
}

/**
 * Get default email template
 * Optimized for Outlook compatibility using table-based layout
 */
export function getDefaultTemplate(): string {
  return `
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>AWS Cost Report</title>
</head>
<body style="margin:0; padding:0; background-color:#f3f4f6; font-family: Arial, sans-serif; -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%;">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color:#f3f4f6; border-collapse:collapse; mso-table-lspace:0pt; mso-table-rspace:0pt;">
    <tr>
      <td align="center" style="padding:30px 15px;">
        <!-- Main Container -->
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="600" style="background-color:#ffffff; border:1px solid #d1d5db; border-collapse:collapse;">

          <!-- Header -->
          <tr>
            <td style="padding:24px 32px; border-bottom:1px solid #e5e7eb;">
              <h1 style="margin:0; font-size:20px; font-weight:600; color:#111827; font-family: Arial, sans-serif;">AWS Cost Report</h1>
              <p style="margin:6px 0 0; font-size:14px; color:#6b7280; font-family: Arial, sans-serif;">{{reportName}}</p>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding:24px 32px;">
              <p style="margin:0 0 12px; font-size:15px; color:#374151; font-family: Arial, sans-serif;">Hello {{userName}},</p>
              <p style="margin:0 0 16px; font-size:15px; color:#4b5563; line-height:1.5;">Your scheduled cost report is ready and attached to this email.</p>

              <!-- Key Details -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse; font-family: Arial, sans-serif;">
                <tr>
                  <td width="140" style="padding:6px 12px 6px 0; border-bottom:1px solid #f3f4f6; font-size:14px; color:#6b7280;">Report Period</td>
                  <td style="padding:6px 0; border-bottom:1px solid #f3f4f6; font-size:14px; color:#111827; font-weight:500;">{{timeframe}}</td>
                </tr>
                <tr>
                  <td style="padding:6px 12px 6px 0; border-bottom:1px solid #f3f4f6; font-size:14px; color:#6b7280;">Data Mode</td>
                  <td style="padding:6px 0; border-bottom:1px solid #f3f4f6; font-size:14px; color:#111827; font-weight:500;">{{dataMode}}</td>
                </tr>
                <tr>
                  <td style="padding:6px 12px 6px 0; border-bottom:1px solid #f3f4f6; font-size:14px; color:#6b7280;">Accounts</td>
                  <td style="padding:6px 0; border-bottom:1px solid #f3f4f6; font-size:14px; color:#111827; font-weight:500;">{{accountCount}} accounts</td>
                </tr>
                <tr>
                  <td style="padding:6px 12px 6px 0; border-bottom:1px solid #f3f4f6; font-size:14px; color:#6b7280;">Format</td>
                  <td style="padding:6px 0; border-bottom:1px solid #f3f4f6; font-size:14px; color:#111827; font-weight:500;">{{format}}</td>
                </tr>
                <tr>
                  <td style="padding:6px 12px 6px 0; font-size:14px; color:#6b7280;">Generated</td>
                  <td style="padding:6px 0; font-size:14px; color:#111827; font-weight:500;">{{timestamp}}</td>
                </tr>
              </table>

              <p style="margin:16px 0 8px; font-size:15px; color:#4b5563; line-height:1.5;">You can download the report directly or visit the GHOST Dashboard for interactive analysis.</p>

              <!-- Download Report Button (conditional) -->
              {{#if downloadUrl}}
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin:12px auto;">
                <tr>
                  <td align="center" style="border-radius:6px; background:#16a34a;">
                    <!--[if mso]>
                      <v:roundrect xmlns:v="urn:schemas-microsoft-com:vml"
                        xmlns:w="urn:schemas-microsoft-com:office:word"
                        href="{{downloadUrl}}" style="height:42px;v-text-anchor:middle;width:160px;"
                        arcsize="15%" strokecolor="#16a34a" fillcolor="#16a34a">
                        <w:anchorlock/>
                        <center style="color:#ffffff; font-family:Arial, sans-serif; font-size:14px; font-weight:bold;">Download Report</center>
                      </v:roundrect>
                    <![endif]-->
                    <!--[if !mso]><!-->
                      <a href="{{downloadUrl}}"
                         style="display:inline-block; padding:12px 24px; background:#16a34a; color:#ffffff; font-size:14px; font-weight:bold; text-decoration:none; border-radius:6px; border:0; font-family:Arial, sans-serif;">Download Report</a>
                    <!--<![endif]-->
                  </td>
                </tr>
              </table>
              {{/if}}

              <!-- Open Dashboard Button -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin:12px auto;">
                <tr>
                  <td align="center" style="border-radius:6px; background:#2563eb;">
                    <!--[if mso]>
                      <v:roundrect xmlns:v="urn:schemas-microsoft-com:vml"
                        xmlns:w="urn:schemas-microsoft-com:office:word"
                        href="{{siteUrl}}" style="height:42px;v-text-anchor:middle;width:160px;"
                        arcsize="15%" strokecolor="#2563eb" fillcolor="#2563eb">
                        <w:anchorlock/>
                        <center style="color:#ffffff; font-family:Arial, sans-serif; font-size:14px; font-weight:bold;">Open Dashboard</center>
                      </v:roundrect>
                    <![endif]-->
                    <!--[if !mso]><!-->
                      <a href="{{siteUrl}}"
                         style="display:inline-block; padding:12px 24px; background:#2563eb; color:#ffffff; font-size:14px; font-weight:bold; text-decoration:none; border-radius:6px; border:0; font-family:Arial, sans-serif;">Open Dashboard</a>
                    <!--<![endif]-->
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:20px 32px; border-top:1px solid #e5e7eb; text-align:center;">
              <p style="margin:0 0 4px; font-size:13px; font-weight:600; color:#374151;">GHOST Cost Dashboard</p>
              <p style="margin:2px 0; font-size:12px; color:#9ca3af;">Automated Report &bull; Sent to {{recipientEmail}}</p>
              <p style="margin:10px 0 0;">
                <a href="{{siteUrl}}/profile" style="font-size:12px; color:#4b5563; text-decoration:none; font-family: Arial, sans-serif;">View Your Profile</a>
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `.trim()
}
