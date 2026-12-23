<template>
  <UCard>
    <template #header>
      <div class="space-y-3">
        <div class="flex justify-between items-center">
          <div class="text-lg font-semibold text-gray-900 dark:text-white">EC2 Instances</div>
          <div class="flex gap-2 items-center">
            <UInput
              class="w-auto"
              v-model="searchQuery"
              placeholder="Search instances..."
              icon="i-heroicons-magnifying-glass"
              size="sm"
            />
            <USelect
              class="w-auto"
              v-model="stateFilter"
              :items="stateOptions"
              size="sm"
              placeholder="All States"
            />
          </div>
        </div>

        <!-- Summary Stats -->
        <div v-if="!loading && instanceSummary" class="grid grid-cols-3 gap-3 pt-2 border-t border-gray-200 dark:border-gray-700">
          <div class="text-sm">
            <div class="text-gray-600 dark:text-gray-400">Total Instances</div>
            <div class="text-lg font-semibold text-gray-900 dark:text-white">{{ instanceSummary.total }}</div>
          </div>
          <div class="text-sm">
            <div class="text-gray-600 dark:text-gray-400">GDMS Managed</div>
            <div class="text-lg font-semibold text-blue-600 dark:text-blue-400">
              {{ instanceSummary.gdmsManaged }} / {{ instanceSummary.notManaged + instanceSummary.unknown }}
            </div>
            <div class="text-xs text-gray-500 dark:text-gray-500">Managed / Not Managed</div>
          </div>
          <div class="text-sm">
            <div class="text-gray-600 dark:text-gray-400">Monthly Cost Est.</div>
            <div class="text-lg font-semibold text-green-600 dark:text-green-400">${{ instanceSummary.totalCost?.toFixed(2) || 'N/A' }}</div>
          </div>
        </div>
      </div>
    </template>

    <CenteredLoadingSpinner v-if="loading" />
    <div v-else-if="filteredInstances.length === 0" class="text-center text-gray-600 dark:text-gray-400 py-8">
      No instances found
    </div>
    <div v-else class="overflow-x-auto overflow-y-auto relative" style="max-height: 600px;">
      <UTable :data="filteredInstances" :columns="toTableColumns(columns)" :ui="{ root: 'relative', thead: 'sticky top-0 z-10 bg-gray-100 dark:bg-gray-900 shadow-md' }">
      <!-- Instance Name -->
      <template #instanceName-cell="{ row: { original: row } }">
        <NuxtLink v-if="row.resourceId" :to="`/account/${accountId}/instance/${row.resourceId}`" class="flex items-center gap-2 hover:text-primary-500 transition-colors">
          <UIcon
            :name="row.instanceState === 'running' ? 'i-heroicons-play-circle' : 'i-heroicons-stop-circle'"
            :class="row.instanceState === 'running' ? 'text-green-400' : 'text-gray-400'"
          />
          <div>
            <div class="font-medium">{{ row.instanceName || 'Unnamed' }}</div>
            <div class="text-xs text-gray-500">{{ row.resourceId }}</div>
          </div>
        </NuxtLink>
        <div v-else class="flex items-center gap-2">
          <UIcon name="i-heroicons-stop-circle" class="text-gray-400" />
          <div>
            <div class="font-medium">{{ row.instanceName || 'Unnamed' }}</div>
          </div>
        </div>
      </template>

      <!-- Instance Type -->
      <template #instanceType-cell="{ row: { original: row } }">
        <UBadge color="neutral" variant="soft">{{ row.instanceType }}</UBadge>
      </template>

      <!-- State -->
      <template #instanceState-cell="{ row: { original: row } }">
        <UBadge
          :color="getStateColor(row.instanceState)"
          variant="soft"
        >
          {{ row.instanceState }}
        </UBadge>
      </template>

      <!-- Utilization -->
      <template #utilization-cell="{ row: { original: row } }">
        <template v-if="getUtilizationEntry(row.resourceId)">
          <UTooltip :text="getUtilizationTooltip(row.resourceId)">
            <UBadge
              :color="getUtilizationColor(getUtilizationEntry(row.resourceId)!.classification)"
              variant="soft"
              size="xs"
            >
              {{ getUtilizationLabel(getUtilizationEntry(row.resourceId)!.classification) }}
            </UBadge>
          </UTooltip>
        </template>
        <span v-else class="text-gray-400 text-xs">—</span>
      </template>

      <!-- IP Addresses -->
      <template #ipAddresses-cell="{ row: { original: row } }">
        <div class="text-sm space-y-1">
          <div v-if="row.networkInfo?.privateIpAddress" class="text-gray-700 dark:text-gray-300">
            <span class="text-gray-500">Private:</span> {{ row.networkInfo.privateIpAddress }}
          </div>
          <div v-if="row.networkInfo?.publicIpAddress" class="text-green-400">
            <span class="text-gray-500">Public:</span> {{ row.networkInfo.publicIpAddress }}
          </div>
          <div v-if="!row.networkInfo?.privateIpAddress && !row.networkInfo?.publicIpAddress" class="text-gray-500">
            N/A
          </div>
        </div>
      </template>

      <!-- Last State Change -->
      <template #configurationItemCaptureTime-cell="{ row: { original: row } }">
        <div v-if="row.configurationItemCaptureTime" class="text-sm">
          {{ formatDateOnly(row.configurationItemCaptureTime) }}
        </div>
        <div v-else class="text-gray-500 text-sm">N/A</div>
      </template>

      <!-- Pricing -->
      <template #pricing-cell="{ row: { original: row } }">
        <div v-if="row.pricingInfo" class="text-sm">
          <div class="font-medium text-green-400">
            ${{ row.pricingInfo.monthlyEstimate?.toFixed(2) }}
          </div>
          <div class="text-xs text-gray-500">
            ${{ row.pricingInfo.hourlyRate?.toFixed(4) }}/hr
          </div>
        </div>
        <div v-else class="text-gray-500 text-sm">N/A</div>
      </template>

      <!-- Schedule -->
      <template #schedule-cell="{ row: { original: row } }">
        <div v-if="row.schedulingInfo?.hasSchedule" class="space-y-1 w-[180px] min-w-[180px] max-w-[180px]">
          <UTooltip v-if="row.schedulingInfo.scheduleName" :text="row.schedulingInfo.scheduleName">
            <div class="text-sm truncate">{{ row.schedulingInfo.scheduleName }}</div>
          </UTooltip>
          <UTooltip v-if="row.schedulingInfo.lastScheduleMessage" :text="row.schedulingInfo.lastScheduleMessage">
            <div class="text-xs text-gray-500 truncate">
              {{ row.schedulingInfo.lastScheduleMessage }}
            </div>
          </UTooltip>
        </div>
        <UBadge v-else color="yellow" variant="soft">No Schedule</UBadge>
      </template>

      <!-- Tags -->
      <template #tags-cell="{ row: { original: row } }">
        <div class="flex flex-wrap gap-1">
          <UBadge
            v-if="row.metadata?.tags?.SWFactory === 'true'"
            color="purple"
            variant="soft"
            size="xs"
          >
            SWFactory
          </UBadge>
          <UBadge
            v-if="row.managementInfo?.isGDMSManaged"
            color="blue"
            variant="soft"
            size="xs"
          >
            GDMS
          </UBadge>
          <UBadge
            v-if="row.metadata?.environment"
            color="neutral"
            variant="soft"
            size="xs"
          >
            {{ row.metadata.environment }}
          </UBadge>
          <UBadge
            v-if="otherTagsCount(row) > 0"
            color="neutral"
            variant="outline"
            size="xs"
            class="cursor-pointer hover:bg-gray-100 dark:hover:bg-gray-700"
            @click="showAllTags(row)"
          >
            +{{ otherTagsCount(row) }} more
          </UBadge>
        </div>
      </template>

      <!-- Region -->
      <template #region-cell="{ row: { original: row } }">
        <div class="text-sm text-gray-600 dark:text-gray-400">{{ row.region }}</div>
      </template>
    </UTable>
    </div>

    <!-- Tags Modal -->
    <UModal v-model:open="tagsModalOpen" scrollable>
      <template #content>
        <UCard>
          <template #header>
            <div class="flex justify-between items-center">
              <h3 class="text-lg font-semibold text-gray-900 dark:text-white">All Tags - {{ selectedInstance?.instanceName || selectedInstance?.resourceId }}</h3>
              <UButton icon="i-heroicons-x-mark" color="neutral" variant="ghost" @click="tagsModalOpen = false" />
            </div>
          </template>

          <div v-if="selectedInstance?.metadata?.tags" class="space-y-2">
            <div
              v-for="[key, value] in Object.entries(selectedInstance.metadata.tags)"
              :key="key"
              class="flex justify-between items-start p-2 bg-gray-100 dark:bg-gray-800/50 rounded"
            >
              <div class="font-medium text-sm break-all">{{ key }}</div>
              <div class="text-sm text-gray-600 dark:text-gray-400 ml-4 break-all">{{ value }}</div>
            </div>
          </div>
          <div v-else class="text-center text-gray-600 dark:text-gray-400 py-4">
            No tags found
          </div>
        </UCard>
      </template>
    </UModal>
  </UCard>
</template>

<script setup lang="ts">
const logger = createLogger('InstancesTable')

interface Props {
  accountId: string
  utilizationMap?: Record<string, { classification: string; reasons: string[] }>
}

const props = defineProps<Props>()

const loading = ref(true)
const instances = ref<any[]>([])
const searchQuery = ref('')
const stateFilter = ref('all')
const tagsModalOpen = ref(false)
const selectedInstance = ref<any>(null)

// Compute summary statistics
const instanceSummary = computed(() => {
  if (instances.value.length === 0) return null

  const summary = {
    total: instances.value.length,
    gdmsManaged: 0,
    notManaged: 0,
    unknown: 0,
    totalCost: 0
  }

  instances.value.forEach(instance => {
    // GDMS management counts
    if (instance.managementInfo?.isGDMSManaged === true) {
      summary.gdmsManaged++
    } else if (instance.managementInfo?.gdmsManagedValue !== undefined) {
      summary.notManaged++
    } else {
      summary.unknown++
    }

    // Total cost
    if (instance.pricingInfo?.monthlyEstimate) {
      summary.totalCost += instance.pricingInfo.monthlyEstimate
    }
  })

  return summary
})

const stateOptions = [
  { label: 'All States', value: 'all' },
  { label: 'Running', value: 'running' },
  { label: 'Stopped', value: 'stopped' },
  { label: 'Terminated', value: 'terminated' }
]

const columns = [
  { key: 'instanceName', label: 'Name' },
  { key: 'instanceType', label: 'Type' },
  { key: 'instanceState', label: 'State' },
  { key: 'utilization', label: 'Utilization' },
  { key: 'ipAddresses', label: 'IP Addresses' },
  { key: 'configurationItemCaptureTime', label: 'Last State Change' },
  { key: 'pricing', label: 'Monthly Cost' },
  { key: 'schedule', label: 'Schedule' },
  { key: 'tags', label: 'Tags' },
  { key: 'region', label: 'Region' }
]

const { formatDateOnly } = useDateFormatter()

// Fetch instances with pricing
const fetchInstances = async () => {
  loading.value = true
  try {
    const response = await fetch(`/api/instances?environment=govcloud&accountIds=${props.accountId}&limit=2000&includeOptimizationHints=false&includePricing=true`)
    const data = await response.json()
    instances.value = data.data?.instances || []
  } catch (error) {
    logger.error('Error fetching instances:', error)
    instances.value = []
  } finally {
    loading.value = false
  }
}

// Filter instances
const filteredInstances = computed(() => {
  let filtered = instances.value

  // Filter by state
  if (stateFilter.value !== 'all') {
    filtered = filtered.filter(i => i.instanceState === stateFilter.value)
  }

  // Filter by search query
  if (searchQuery.value) {
    const query = searchQuery.value.toLowerCase()
    filtered = filtered.filter(i =>
      i.instanceName?.toLowerCase().includes(query) ||
      i.resourceId?.toLowerCase().includes(query) ||
      i.instanceType?.toLowerCase().includes(query)
    )
  }

  return filtered
})

// Helper functions
const getStateColor = (state: string) => {
  switch (state) {
    case 'running': return 'green'
    case 'stopped': return 'gray'
    case 'terminated': return 'red'
    case 'stopping': return 'yellow'
    case 'pending': return 'blue'
    default: return 'gray'
  }
}

const getUtilizationEntry = (resourceId: string) => {
  return props.utilizationMap?.[resourceId] || null
}

const getUtilizationTooltip = (resourceId: string): string => {
  const entry = props.utilizationMap?.[resourceId]
  if (!entry) return 'No data'
  const reasons = Array.isArray(entry.reasons) ? entry.reasons : []
  return reasons.length > 0 ? reasons.join('; ') : 'No details'
}

const getUtilizationColor = (classification: string) => {
  const colors: Record<string, string> = {
    // Must match UtilizationClassification (server/utils/instance-utilization-classifier.ts)
    'over-provisioned': 'yellow',
    'under-provisioned': 'purple',
    'optimized': 'green',
    'no-data': 'gray'
  }
  return colors[classification] || 'gray'
}

const getUtilizationLabel = (classification: string) => {
  const labels: Record<string, string> = {
    'over-provisioned': 'Over-prov.',
    'under-provisioned': 'Under-prov.',
    'optimized': 'Optimized',
    'no-data': 'No Data'
  }
  return labels[classification] || classification
}

const otherTagsCount = (row: any) => {
  const tags = row.metadata?.tags || {}
  const displayedTags = ['SWFactory', 'GDMS_Managed', 'Environment', 'Name', 'Schedule', 'ScheduleMessage']
  return Object.keys(tags).filter(key => !displayedTags.includes(key) && !key.startsWith('GD')).length
}

const showAllTags = (row: any) => {
  selectedInstance.value = row
  tagsModalOpen.value = true
}

onMounted(() => {
  fetchInstances()
})

watch(() => props.accountId, () => {
  fetchInstances()
})
</script>
