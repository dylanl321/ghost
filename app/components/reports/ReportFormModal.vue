<template>
  <UModal v-model:open="isOpen" :ui="{ content: 'sm:max-w-2xl' }" scrollable @after:leave="onAfterLeave">
    <template #content>
      <UCard
        :ui="{ root: 'border-0 divide-y divide-gray-200 dark:divide-gray-700', body: 'p-0 sm:p-0', header: 'py-4 px-6 sm:px-6', footer: 'py-4 px-6 sm:px-6' }"
      >
        <template #header>
          <div class="flex items-center justify-between">
            <div class="flex items-center gap-2">
              <h3 class="text-lg font-semibold text-gray-900 dark:text-white">
                {{ editingReport ? 'Edit Report' : 'Create Scheduled Report' }}
              </h3>
              <UTooltip text="Learn how to configure scheduled reports">
                <NuxtLink to="/support/docs?topic=reports-guide" class="text-gray-400 hover:text-gray-300">
                  <UIcon name="i-heroicons-question-mark-circle" class="w-5 h-5" />
                </NuxtLink>
              </UTooltip>
            </div>
            <UButton
              color="neutral"
              variant="ghost"
              icon="i-heroicons-x-mark-20-solid"
              size="sm"
              @click="handleClose"
            />
          </div>
        </template>

        <!-- Step Progress -->
        <div class="px-6 pt-6 pb-4">
          <div class="flex items-center justify-between">
            <div
              v-for="(step, index) in steps"
              :key="index"
              class="flex items-center flex-1"
            >
              <div class="flex flex-col items-center flex-1">
                <div
                  :class="[
                    'w-8 h-8 rounded-full flex items-center justify-center text-sm font-semibold transition-colors',
                    currentStep >= index
                      ? 'bg-blue-600 text-white'
                      : 'bg-gray-200 dark:bg-gray-700 text-gray-500 dark:text-gray-400'
                  ]"
                >
                  {{ index + 1 }}
                </div>
                <span
                  :class="[
                    'text-xs mt-1',
                    currentStep >= index
                      ? 'text-gray-900 dark:text-white font-medium'
                      : 'text-gray-500 dark:text-gray-400'
                  ]"
                >
                  {{ step }}
                </span>
              </div>
              <div
                v-if="index < steps.length - 1"
                :class="[
                  'h-0.5 flex-1 transition-colors',
                  currentStep > index
                    ? 'bg-blue-600'
                    : 'bg-gray-200 dark:bg-gray-700'
                ]"
              />
            </div>
          </div>
        </div>

        <!-- Form Content -->
        <div class="px-6 py-6 space-y-6">
          <!-- Step 1: Basic Info -->
          <div v-show="currentStep === 0" class="space-y-4">
            <UFormField label="Report Name" required>
              <UInput
                v-model="form.reportName"
                placeholder="e.g., Monthly Cost Summary"
                :error="errors.reportName"
              />
            </UFormField>

            <UFormField label="Description" help="Optional description of this report">
              <UTextarea
                v-model="form.description"
                placeholder="Brief description of what this report covers"
                :rows="3"
              />
            </UFormField>
          </div>

          <!-- Step 2: Report Configuration -->
          <div v-show="currentStep === 1" class="space-y-4">
            <UFormField label="Accounts" help="Leave empty for org-wide report">
              <USelectMenu
                v-model="form.accounts"
                :items="accountOptions"
                multiple
                placeholder="Select accounts (or leave empty for all)"
                value-key="id"
                label-key="name"
                :search-input="false"
              />
            </UFormField>

            <UFormField label="Timeframe" required>
              <USelect
                v-model="form.reportConfig.timeframe"
                :items="timeframeOptions"
              />
            </UFormField>

            <UFormField label="Data Mode" required>
              <div class="flex gap-4">
                <RadioOption
                  v-model="form.reportConfig.dataMode"
                  value="billable"
                  label="Billable (Raw AWS costs)"
                />
                <RadioOption
                  v-model="form.reportConfig.dataMode"
                  value="proforma"
                  label="Proforma (With savings plans)"
                />
              </div>
            </UFormField>

            <UFormField label="Report Format" required>
              <div class="grid grid-cols-2 gap-3">
                <RadioOption
                  v-for="format in formatOptions"
                  :key="format.value"
                  v-model="form.reportConfig.format"
                  :value="format.value"
                  :label="format.label"
                />
              </div>
            </UFormField>

            <UFormField label="Include in Report">
              <div class="space-y-2">
                <UCheckbox
                  v-model="form.reportConfig.includeServices"
                  label="Include service breakdown"
                />
                <UCheckbox
                  v-model="form.reportConfig.includeHistorical"
                  label="Include historical trends"
                />
                <UCheckbox
                  v-model="form.reportConfig.includeForecast"
                  label="Include cost forecast"
                />
              </div>
            </UFormField>

            <UFormField label="AI Enhancements" help="Available for PDF reports only">
              <UCheckbox
                v-model="form.includeAI"
                label="Include AI-powered cost analysis (recommended)"
                :disabled="form.reportConfig.format !== 'pdf'"
              />
              <p class="text-xs text-gray-500 dark:text-gray-400 mt-1 ml-6">
                Add intelligent insights and recommendations using Claude AI
              </p>
            </UFormField>
          </div>

          <!-- Step 3: Schedule -->
          <div v-show="currentStep === 2" class="space-y-4">
            <UFormField label="Frequency" required>
              <USelect
                v-model="form.schedule.frequency"
                :items="frequencyOptions"
                @change="handleFrequencyChange"
              />
            </UFormField>

            <!-- Day of Week (Weekly) -->
            <UFormField
              v-if="form.schedule.frequency === 'weekly'"
              label="Day of Week"
              required
            >
              <USelect
                v-model="form.schedule.dayOfWeek"
                :items="dayOfWeekOptions"
              />
            </UFormField>

            <!-- Day of Month (Monthly) -->
            <UFormField
              v-if="form.schedule.frequency === 'monthly'"
              label="Day of Month"
              required
            >
              <USelect
                v-model="form.schedule.dayOfMonth"
                :items="dayOfMonthOptions"
              />
            </UFormField>

            <!-- Month of Quarter (Quarterly) -->
            <UFormField
              v-if="form.schedule.frequency === 'quarterly'"
              label="Month of Quarter"
              required
            >
              <USelect
                v-model="form.schedule.monthOfQuarter"
                :items="monthOfQuarterOptions"
              />
            </UFormField>

            <UFormField label="Time" required>
              <UInput
                v-model="form.schedule.time"
                type="time"
                placeholder="09:00"
              />
            </UFormField>

            <UFormField label="Timezone" required>
              <USelect
                v-model="form.schedule.timezone"
                :items="timezoneOptions"
              />
            </UFormField>

            <!-- Next Run Preview -->
            <div v-if="nextRunPreview" class="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-4">
              <div class="flex items-start gap-2">
                <Icon name="i-heroicons-information-circle" class="w-5 h-5 text-blue-600 dark:text-blue-400 mt-0.5" />
                <div>
                  <p class="text-sm font-medium text-blue-900 dark:text-blue-100">
                    Next scheduled run:
                  </p>
                  <p class="text-sm text-blue-700 dark:text-blue-300 mt-1">
                    {{ nextRunPreview }}
                  </p>
                </div>
              </div>
            </div>
          </div>

          <!-- Step 4: Email Settings -->
          <div v-show="currentStep === 3" class="space-y-4">
            <UFormField
              label="Recipients"
              :help="isAdmin ? 'Enter email addresses separated by commas' : 'Reports will be sent to your email'"
              required
            >
              <UInput
                v-if="isAdmin"
                v-model="recipientsInput"
                placeholder="user1@example.com, user2@example.com"
                :error="errors.recipients"
              />
              <UInput
                v-else
                :model-value="userEmail"
                readonly
                disabled
              />
            </UFormField>

            <UFormField label="Email Subject">
              <UInput
                v-model="form.emailTemplate.subject"
                placeholder="AWS Cost Report for {{reportPeriod}}"
              />
              <template #help>
                <details class="mt-2">
                  <summary class="text-xs text-blue-600 dark:text-blue-400 cursor-pointer hover:underline">
                    View all available variables (click to expand)
                  </summary>
                  <div v-pre class="mt-2 p-3 bg-gray-50 dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 text-xs space-y-3">
                    <div>
                      <p class="font-semibold text-gray-900 dark:text-white mb-1">Basic Info:</p>
                      <p class="text-gray-600 dark:text-gray-400">
                        {{reportName}}, {{timeframe}}, {{dataMode}}, {{accountCount}}, {{format}}
                      </p>
                    </div>
                    <div>
                      <p class="font-semibold text-gray-900 dark:text-white mb-1">Current Date (when report runs):</p>
                      <p class="text-gray-600 dark:text-gray-400">
                        {{currentDate}}, {{currentMonth}}, {{currentYear}}, {{currentDay}}
                      </p>
                    </div>
                    <div>
                      <p class="font-semibold text-gray-900 dark:text-white mb-1">Report Period Start:</p>
                      <p class="text-gray-600 dark:text-gray-400">
                        {{startDate}}, {{startMonth}}, {{startYear}}, {{startDay}}
                      </p>
                    </div>
                    <div>
                      <p class="font-semibold text-gray-900 dark:text-white mb-1">Report Period End:</p>
                      <p class="text-gray-600 dark:text-gray-400">
                        {{endDate}}, {{endMonth}}, {{endYear}}, {{endDay}}
                      </p>
                    </div>
                    <div>
                      <p class="font-semibold text-gray-900 dark:text-white mb-1">Computed Values:</p>
                      <p class="text-gray-600 dark:text-gray-400">
                        {{dateRange}}, {{reportPeriod}}, {{quarter}}
                      </p>
                    </div>
                    <div class="pt-2 border-t border-gray-300 dark:border-gray-600">
                      <p class="text-gray-700 dark:text-gray-300 italic">
                        <span class="font-semibold">Example:</span> "Cost Report for {{startMonth}} {{startYear}}"
                        <br>
                        <span class="text-gray-500 dark:text-gray-400">(For a report on Oct 5th covering September, this becomes "Cost Report for September 2025")</span>
                      </p>
                    </div>
                  </div>
                </details>
              </template>
            </UFormField>

            <UFormField>
              <UCheckbox
                v-model="customizeBody"
                label="Customize email body (Advanced)"
                description="Customize the email content using template variables"
              />
            </UFormField>

            <!-- Custom Body Editor -->
            <UFormField
              v-if="customizeBody"
              label="Email Body"
              help="Enter custom HTML or plain text. Use variables like {{reportName}}, {{timeframe}}, etc."
            >
              <UTextarea
                v-model="form.emailTemplate.body"
                placeholder="<p>Hello {{userName}},</p><p>Your AWS cost report for {{reportPeriod}} is ready. Total accounts: {{accountCount}}.</p>"
                :rows="10"
              />
              <template #help>
                <details class="mt-2">
                  <summary class="text-xs text-blue-600 dark:text-blue-400 cursor-pointer hover:underline">
                    View all available variables (click to expand)
                  </summary>
                  <div v-pre class="mt-2 p-3 bg-gray-50 dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 text-xs space-y-3">
                    <div>
                      <p class="font-semibold text-gray-900 dark:text-white mb-1">Basic Info:</p>
                      <p class="text-gray-600 dark:text-gray-400">
                        {{reportName}}, {{timeframe}}, {{dataMode}}, {{accountCount}}, {{format}}
                      </p>
                    </div>
                    <div>
                      <p class="font-semibold text-gray-900 dark:text-white mb-1">Current Date (when report runs):</p>
                      <p class="text-gray-600 dark:text-gray-400">
                        {{currentDate}}, {{currentMonth}}, {{currentYear}}, {{currentDay}}
                      </p>
                    </div>
                    <div>
                      <p class="font-semibold text-gray-900 dark:text-white mb-1">Report Period Start:</p>
                      <p class="text-gray-600 dark:text-gray-400">
                        {{startDate}}, {{startMonth}}, {{startYear}}, {{startDay}}
                      </p>
                    </div>
                    <div>
                      <p class="font-semibold text-gray-900 dark:text-white mb-1">Report Period End:</p>
                      <p class="text-gray-600 dark:text-gray-400">
                        {{endDate}}, {{endMonth}}, {{endYear}}, {{endDay}}
                      </p>
                    </div>
                    <div>
                      <p class="font-semibold text-gray-900 dark:text-white mb-1">Computed Values:</p>
                      <p class="text-gray-600 dark:text-gray-400">
                        {{dateRange}}, {{reportPeriod}}, {{quarter}}
                      </p>
                    </div>
                    <div>
                      <p class="font-semibold text-gray-900 dark:text-white mb-1">Additional:</p>
                      <p class="text-gray-600 dark:text-gray-400">
                        {{userName}}, {{timestamp}}, {{siteUrl}}, {{recipientEmail}}
                      </p>
                    </div>
                    <div class="pt-2 border-t border-gray-300 dark:border-gray-600">
                      <p class="text-gray-700 dark:text-gray-300 italic">
                        <span class="font-semibold">HTML Example:</span> "&lt;p&gt;Report for {{startMonth}} {{startYear}}&lt;/p&gt;"
                        <br>
                        <span class="text-gray-500 dark:text-gray-400">(You can use HTML tags for formatting)</span>
                      </p>
                    </div>
                  </div>
                </details>
              </template>
            </UFormField>

            <!-- View Default Template Helper -->
            <div v-if="customizeBody" class="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-4">
              <details>
                <summary class="text-sm font-medium text-blue-900 dark:text-blue-100 cursor-pointer hover:underline">
                  View default email template (for reference)
                </summary>
                <div class="mt-3 p-3 bg-white dark:bg-gray-900 rounded border border-blue-200 dark:border-blue-700 text-xs overflow-x-auto">
                  <pre class="text-gray-700 dark:text-gray-300 whitespace-pre-wrap">{{defaultTemplatePreview}}</pre>
                </div>
              </details>
            </div>

            <div class="bg-gray-50 dark:bg-gray-800 rounded-lg p-4">
              <p class="text-sm text-gray-600 dark:text-gray-400">
                <Icon name="i-heroicons-information-circle" class="w-4 h-4 inline mr-1" />
                A formatted email will be used with your report attached.
              </p>
            </div>
          </div>
        </div>

        <template #footer>
          <div class="flex justify-between">
            <UButton
              v-if="currentStep > 0"
              color="neutral"
              variant="ghost"
              @click="prevStep"
            >
              Back
            </UButton>
            <div v-else></div>

            <div class="flex gap-2">
              <UButton
                color="neutral"
                variant="ghost"
                @click="handleClose"
              >
                Cancel
              </UButton>
              <UButton
                v-if="currentStep < steps.length - 1"
                color="blue"
                @click="nextStep"
                :disabled="!canProceed"
              >
                Next
              </UButton>
              <UButton
                v-else
                color="blue"
                @click="handleSubmit"
                :loading="submitting"
                :disabled="!canProceed"
              >
                {{ editingReport ? 'Save Changes' : 'Create Report' }}
              </UButton>
            </div>
          </div>
        </template>
      </UCard>
    </template>
  </UModal>
</template>

<script setup lang="ts">
import { calculateNextRunTime } from '#shared/utils/report-schedule'
import type { ScheduledReport, CreateReportRequest, UpdateReportRequest } from '#shared/types/scheduled-reports'

const props = defineProps<{
  modelValue: boolean
  editingReport?: ScheduledReport | null
  isAdmin?: boolean
  userEmail?: string
  initialConfig?: Partial<CreateReportRequest>
  // Bound by the parent's @submit. Declared as a prop (not an emit) so the modal can
  // await the save and clear its loading state when the save fails.
  onSubmit?: (data: CreateReportRequest | UpdateReportRequest) => unknown
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
}>()

const isOpen = computed({
  get: () => props.modelValue,
  set: (value) => emit('update:modelValue', value)
})

const steps = ['Basic Info', 'Configuration', 'Schedule', 'Email']
const currentStep = ref(0)
const submitting = ref(false)
const errors = ref<Record<string, string>>({})

// Form data
const form = ref({
  reportName: '',
  description: '',
  accounts: [] as string[],
  includeAI: true, // Default to enabled
  reportConfig: {
    timeframe: 'lastMonth' as any,
    dataMode: 'billable' as any,
    viewType: 'summary',
    format: 'pdf' as any,
    includeServices: true,
    includeHistorical: true,
    includeForecast: false
  },
  schedule: {
    frequency: 'monthly' as any,
    dayOfWeek: 1,
    dayOfMonth: 1,
    monthOfQuarter: 1,
    time: '09:00',
    timezone: 'America/New_York'
  },
  emailTemplate: {
    subject: 'AWS Cost Report for {{reportPeriod}}',
    body: '',
    isCustom: false
  }
})

const recipientsInput = ref('')
const customizeBody = ref(false)

// Default email template preview (Outlook-compatible version)
const defaultTemplatePreview = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN">
<html>
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
  <title>AWS Cost Report</title>
</head>
<body style="margin:0; padding:0; background-color:#f3f4f6; -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%;">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color:#f3f4f6; border-collapse:collapse;">
    <tr>
      <td align="center" style="padding:30px 15px;">
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="600" style="background-color:#ffffff; border:1px solid #d1d5db; border-collapse:collapse;">
          <!-- Header -->
          <tr>
            <td style="padding:24px 32px; border-bottom:1px solid #e5e7eb;">
              <h1 style="margin:0; font-size:20px; font-weight:600; color:#111827;">AWS Cost Report</h1>
              <p style="margin:6px 0 0; font-size:14px; color:#6b7280;">{{reportName}}</p>
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding:24px 32px;">
              <p style="margin:0 0 12px; font-size:15px; color:#374151;">Hello {{userName}},</p>
              <p style="margin:0 0 16px; font-size:15px; color:#4b5563; line-height:1.5;">Your scheduled cost report is ready and attached to this email.</p>
              <!-- Key Details -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;">
                <tr>
                  <td width="140" style="padding:6px 12px 6px 0; border-bottom:1px solid #f3f4f6; font-size:14px; color:#6b7280;">Report Period</td>
                  <td style="padding:6px 0; border-bottom:1px solid #f3f4f6; font-size:14px; color:#111827; font-weight:500;">{{timeframe}}</td>
                </tr>
                <tr>
                  <td style="padding:6px 12px 6px 0; border-bottom:1px solid #f3f4f6; font-size:14px; color:#6b7280;">Data Mode</td>
                  <td style="padding:6px 0; border-bottom:1px solid #f3f4f6; font-size:14px; color:#111827; font-weight:500;">{{dataMode}}</td>
                </tr>
                <tr>
                  <td style="padding:6px 12px 6px 0; font-size:14px; color:#6b7280;">Generated</td>
                  <td style="padding:6px 0; font-size:14px; color:#111827; font-weight:500;">{{timestamp}}</td>
                </tr>
              </table>
              <!-- Button -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin:16px auto;">
                <tr>
                  <td align="center" style="border-radius:6px; background:#2563eb;">
                    <a href="{{siteUrl}}" style="display:inline-block; padding:12px 24px; background:#2563eb; color:#ffffff; font-size:14px; font-weight:bold; text-decoration:none; border-radius:6px; border:0;">Open Dashboard</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="padding:20px 32px; border-top:1px solid #e5e7eb; text-align:center;">
              <p style="margin:0 0 4px; font-size:13px; font-weight:600; color:#374151;">GHOST Cost Dashboard</p>
              <p style="margin:2px 0; font-size:12px; color:#9ca3af;">Sent to {{recipientEmail}}</p>
              <p style="margin:10px 0 0;">
                <a href="{{siteUrl}}/profile" style="font-size:12px; color:#4b5563; text-decoration:none;">View Your Profile</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

// Options
const accountOptions = ref<Array<{ id: string; name: string }>>([])
const timeframeOptions = [
  { label: 'This Month', value: 'thisMonth' },
  { label: 'Last Month', value: 'lastMonth' },
  { label: 'Last 3 Months', value: 'last3Months' },
  { label: 'Last 6 Months', value: 'last6Months' },
  { label: 'Last 12 Months', value: 'last12Months' },
  { label: 'Year to Date', value: 'yearToDate' },
  { label: 'Last Year', value: 'lastYear' }
]

const frequencyOptions = [
  { label: 'Daily', value: 'daily' },
  { label: 'Weekly', value: 'weekly' },
  { label: 'Monthly', value: 'monthly' },
  { label: 'Quarterly', value: 'quarterly' }
]

const formatOptions = [
  { label: 'PDF', value: 'pdf' },
  { label: 'Excel (XLSX)', value: 'xlsx' },
  { label: 'CSV', value: 'csv' },
  { label: 'JSON', value: 'json' }
]

const dayOfWeekOptions = [
  { label: 'Sunday', value: 0 },
  { label: 'Monday', value: 1 },
  { label: 'Tuesday', value: 2 },
  { label: 'Wednesday', value: 3 },
  { label: 'Thursday', value: 4 },
  { label: 'Friday', value: 5 },
  { label: 'Saturday', value: 6 }
]

const dayOfMonthOptions = Array.from({ length: 31 }, (_, i) => ({
  label: `${i + 1}`,
  value: i + 1
}))

const monthOfQuarterOptions = [
  { label: 'First month', value: 1 },
  { label: 'Second month', value: 2 },
  { label: 'Third month', value: 3 }
]

const timezoneOptions = [
  { label: 'Eastern Time (ET)', value: 'America/New_York' },
  { label: 'Central Time (CT)', value: 'America/Chicago' },
  { label: 'Mountain Time (MT)', value: 'America/Denver' },
  { label: 'Pacific Time (PT)', value: 'America/Los_Angeles' },
  { label: 'Alaska Time (AKT)', value: 'America/Anchorage' },
  { label: 'Hawaii Time (HST)', value: 'Pacific/Honolulu' },
  { label: 'UTC', value: 'UTC' }
]

const nextRunPreview = computed(() => {
  // Calculate and display next run time based on current settings
  // Same calculation the server stores, in the schedule's own timezone
  const { time, timezone } = form.value.schedule
  if (!time) return ''
  const next = calculateNextRunTime(form.value.schedule, timezone || 'UTC')

  return next.toLocaleString('en-US', {
    timeZone: timezone || 'UTC',
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short'
  })
})

const canProceed = computed(() => {
  switch (currentStep.value) {
    case 0:
      return form.value.reportName.trim().length > 0
    case 1:
      return true
    case 2:
      return form.value.schedule.time.length > 0
    case 3:
      if (props.isAdmin) {
        return recipientsInput.value.trim().length > 0
      }
      return true
    default:
      return true
  }
})

function nextStep() {
  if (currentStep.value < steps.length - 1) {
    currentStep.value++
  }
}

function prevStep() {
  if (currentStep.value > 0) {
    currentStep.value--
  }
}

function handleFrequencyChange() {
  // Reset day-specific fields when frequency changes
  if (form.value.schedule.frequency === 'daily') {
    form.value.schedule.dayOfWeek = undefined
    form.value.schedule.dayOfMonth = undefined
    form.value.schedule.monthOfQuarter = undefined
  }
}

function handleClose() {
  isOpen.value = false
}

// Runs however the modal closed (buttons, Esc, overlay click) once the leave transition ends
function onAfterLeave() {
  currentStep.value = 0
  resetForm()
}

function resetForm() {
  form.value = {
    reportName: '',
    description: '',
    accounts: [],
    includeAI: true,
    reportConfig: {
      timeframe: 'lastMonth',
      dataMode: 'billable',
      viewType: 'summary',
      format: 'pdf',
      includeServices: true,
      includeHistorical: true,
      includeForecast: false
    },
    schedule: {
      frequency: 'monthly',
      dayOfWeek: 1,
      dayOfMonth: 1,
      monthOfQuarter: 1,
      time: '09:00',
      timezone: 'America/New_York'
    },
    emailTemplate: {
      subject: 'AWS Cost Report for {{reportPeriod}}',
      body: '',
      isCustom: false
    }
  }
  recipientsInput.value = ''
  customizeBody.value = false
  errors.value = {}
}

async function handleSubmit() {
  // Parse recipients
  const recipients = props.isAdmin
    ? recipientsInput.value.split(',').map(e => e.trim()).filter(Boolean)
    : [props.userEmail || '']

  // Set isCustom flag based on whether custom body is provided
  const emailTemplate = {
    ...form.value.emailTemplate,
    isCustom: customizeBody.value && form.value.emailTemplate.body.trim().length > 0
  }

  const data: CreateReportRequest = {
    reportName: form.value.reportName,
    description: form.value.description || undefined,
    reportConfig: {
      accounts: form.value.accounts,
      ...form.value.reportConfig,
      options: {
        includeAI: form.value.includeAI
      }
    },
    schedule: form.value.schedule,
    recipients,
    emailTemplate
  }

  submitting.value = true
  try {
    await props.onSubmit?.(data)
  } finally {
    submitting.value = false
  }
}

// Load editing data or initial config if provided
function loadFromProps(report: ScheduledReport | null | undefined, initial: Partial<CreateReportRequest> | undefined) {
  if (report) {
    // Editing existing report
    form.value = {
      reportName: report.reportName,
      description: report.description || '',
      // Copies, so edits that are cancelled don't change the report shown in the list
      accounts: [...report.reportConfig.accounts],
      includeAI: report.reportConfig.options?.includeAI !== false, // Default to true
      reportConfig: structuredClone(toRaw(report.reportConfig)),
      schedule: structuredClone(toRaw(report.schedule)),
      emailTemplate: structuredClone(toRaw(report.emailTemplate))
    }
    recipientsInput.value = report.recipients.join(', ')
    // Enable customizeBody if custom body exists
    customizeBody.value = report.emailTemplate.body && report.emailTemplate.body.trim().length > 0
  } else if (initial) {
    // Pre-filling from initial config
    if (initial.reportName) form.value.reportName = initial.reportName
    if (initial.description) form.value.description = initial.description
    if (initial.reportConfig) {
      form.value.accounts = initial.reportConfig.accounts || []
      form.value.includeAI = initial.reportConfig.options?.includeAI !== false
      Object.assign(form.value.reportConfig, initial.reportConfig)
    }
    if (initial.schedule) {
      Object.assign(form.value.schedule, initial.schedule)
    }
    if (initial.emailTemplate) {
      Object.assign(form.value.emailTemplate, initial.emailTemplate)
      // Enable customizeBody if custom body exists in initial config
      if (initial.emailTemplate.body && initial.emailTemplate.body.trim().length > 0) {
        customizeBody.value = true
      }
    }
    if (initial.recipients) {
      recipientsInput.value = initial.recipients.join(', ')
    }
  }
}

watch(() => [props.editingReport, props.initialConfig] as const, ([report, initial]) => {
  loadFromProps(report, initial)
}, { immediate: true })

// The form is reset after every close, so reload it when reopened with the same props
watch(isOpen, (open) => {
  if (open) loadFromProps(props.editingReport, props.initialConfig)
})

// Clear body when customizeBody is disabled
watch(customizeBody, (enabled) => {
  if (!enabled) {
    form.value.emailTemplate.body = ''
    form.value.emailTemplate.isCustom = false
  }
})

// Reset submitting when modal closes
watch(isOpen, (value) => {
  if (!value) {
    submitting.value = false
  }
})
</script>
