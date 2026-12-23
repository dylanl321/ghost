<template>
  <div class="h-screen bg-[var(--ghost-bg)] dark:bg-slate-900 flex flex-col overflow-hidden">
    <a
      href="#main-content"
      class="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[100] focus:rounded-md focus:bg-white focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-slate-900 focus:shadow-lg focus:ring-2 focus:ring-emerald-500 dark:focus:bg-slate-800 dark:focus:text-white"
    >
      Skip to main content
    </a>

    <!-- Top Navigation -->
    <TopNav
      :breadcrumbs="breadcrumbs"
      :mobile-menu-open="mobileNavOpen"
      @toggle-mobile-menu="mobileNavOpen = !mobileNavOpen"
    />

    <!-- Phones: the admin sidebar is hidden, so the menu button opens it in a drawer -->
    <USlideover
      v-model:open="mobileNavOpen"
      side="left"
      title="Admin navigation"
      :ui="{ content: 'max-w-xs', header: 'sr-only' }"
    >
      <template #body>
        <AdminNav class="!w-full h-full border-r-0" />
      </template>
    </USlideover>

    <!-- Impersonation Banner -->
    <ClientOnly>
      <ImpersonationBanner />
    </ClientOnly>

    <!-- Main Content Area with Admin Sidebar -->
    <div class="flex-1 min-h-0 flex overflow-hidden">
      <!-- Admin Sidebar Navigation -->
      <AdminNav class="hidden md:flex" />

      <!-- Page Content -->
      <main id="main-content" tabindex="-1" class="flex-1 overflow-y-auto focus:outline-none bg-[var(--ghost-bg)] dark:bg-slate-900">
        <slot />
      </main>
    </div>

    <!-- Footer -->
    <footer class="bg-[var(--ghost-surface-2)] dark:bg-slate-800 border-t border-[color:var(--ghost-border)] dark:border-slate-700 min-h-[53px] flex items-center">
      <div class="px-4 sm:px-6 py-2 flex flex-wrap gap-y-1 justify-between items-center w-full text-sm text-gray-500 dark:text-gray-400">
        <!-- Left: GHOST Branding -->
        <div class="flex items-center gap-3">
          <div class="flex items-center gap-2">
            <UIcon name="i-fa6-solid-ghost" class="h-4 w-4 text-emerald-400" aria-hidden="true" />
            <span class="font-medium text-gray-900 dark:text-gray-300">GHOST</span>
          </div>
          <span class="hidden sm:inline text-gray-600 dark:text-gray-500" aria-hidden="true">|</span>
          <span class="hidden sm:inline text-xs">A product of the GDMS AWS Landing Zone Team</span>
            <span class="text-gray-400" aria-hidden="true">•</span>
            <NuxtLink to="/changelog" class="text-xs hover:text-primary transition-colors">v{{ $config.public.appVersion }}</NuxtLink>
        </div>

        <!-- Right: Feedback -->
        <div class="flex items-center">
          <FeedbackModal />
        </div>
      </div>
    </footer>

    <!-- Development options -->
    <ClientOnly>

      <!-- Dev Options Panel (only shows in dev auth mode) -->
      <DevOptionsPanel />
    </ClientOnly>
  </div>
</template>

<script setup lang="ts">
import { useNavigationStore } from '~/stores/useNavigationStore'

const route = useRoute()
const navigationStore = useNavigationStore()

// This layout has no SideNav, which is what normally tracks the phone breakpoint for TopNav's menu button
const mobileNavOpen = ref(false)
const updateMobileState = () => {
  const mobile = window.innerWidth < 768
  navigationStore.setMobile(mobile)
  if (!mobile) mobileNavOpen.value = false
}
onMounted(() => {
  updateMobileState()
  window.addEventListener('resize', updateMobileState)
})
onBeforeUnmount(() => window.removeEventListener('resize', updateMobileState))
watch(() => route.path, () => { mobileNavOpen.value = false })

// Generate breadcrumbs for admin pages
const breadcrumbs = computed(() => {
  const segments = breadcrumbSegments(route.path)

  const crumbs = [
    { label: 'Dashboard', to: '/' },
    { label: 'Admin', to: '/admin' }
  ]

  // Category name mappings for cleaner display
  const labelMap: Record<string, string> = {
    'configuration': 'Configuration',
    'kirocrew': 'Kiro Crew Configuration',
    'users': 'Users & Access',
    'content': 'Content & Reports',
    'costs': 'Cost Management',
    'ai': 'AI Usage',
    'system': 'System Health',
    'pipelines': 'Pipeline Analytics',
    'budget-alerts': 'Budget Alerts',
    'tag-compliance': 'Tag Compliance',
    'data-validation': 'Data Validation',
    'repositories': 'Repositories',
    'authors': 'Authors'
  }

  // Skip 'admin' segment as it's already in breadcrumbs
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]
    if (!seg) continue

    const label = labelMap[seg] || seg
      .split('-')
      .map(word => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ')

    crumbs.push({
      label,
      to: breadcrumbPath(segments, i + 1),
    })
  }

  // Add tab context as final breadcrumb if present
  const tabParam = route.query.tab as string | undefined
  if (tabParam) {
    const tabLabel = tabParam
      .split('-')
      .map(word => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ')

    crumbs.push({
      label: tabLabel,
      to: route.fullPath,
    })
  }

  return crumbs
})
</script>
