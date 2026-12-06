import {createRouter, createWebHistory} from 'vue-router'
import {authClient} from '@/lib/auth'

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    {path: '/login', name: 'login', component: () => import('@/pages/Login.vue'), meta: {public: true}},
    // The live log opens in its own small window, without the sidebar.
    {path: '/log', name: 'log', component: () => import('@/pages/LogWindow.vue')},
    {
      path: '/',
      component: () => import('@/components/AppShell.vue'),
      children: [
        {path: '', name: 'overview', component: () => import('@/pages/Overview.vue')},
        {path: 'clients', name: 'clients', component: () => import('@/pages/Clients.vue')},
        {path: 'clients/found/:codename', name: 'foundClient', component: () => import('@/pages/FoundClient.vue'), props: true},
        {path: 'clients/:codename', name: 'client', component: () => import('@/pages/ClientDetail.vue'), props: true},
        {path: 'servers', name: 'servers', component: () => import('@/pages/Servers.vue')},
        {path: 'servers/:id', name: 'server', component: () => import('@/pages/ServerDetail.vue'), props: true},
        {path: 'analytics', name: 'analytics', component: () => import('@/pages/Analytics.vue')},
        {path: 'alerts', name: 'alerts', component: () => import('@/pages/Alerts.vue')},
        {path: 'errors', name: 'errors', component: () => import('@/pages/Errors.vue')},
        {path: 'tasks', name: 'tasks', component: () => import('@/pages/Tasks.vue')},
        {path: 'cleanup', name: 'cleanup', component: () => import('@/pages/Cleanup.vue')},
        {path: 'rollouts', name: 'rollouts', component: () => import('@/pages/Rollouts.vue')},
        {path: 'releases', name: 'releases', component: () => import('@/pages/Releases.vue')},
        {path: 'migrations', name: 'migrations', component: () => import('@/pages/Migrations.vue')},
        {path: 'clusters', name: 'clusters', component: () => import('@/pages/Clusters.vue')},
        {path: 'backups', name: 'backups', component: () => import('@/pages/Backups.vue')},
        {path: 'settings/:tab?', name: 'settings', component: () => import('@/pages/Settings.vue'), props: true},
        {path: 'audit', name: 'audit', component: () => import('@/pages/Audit.vue')},
      ],
    },
    {path: '/:pathMatch(.*)*', redirect: '/'},
  ],
})

router.beforeEach(async (to) => {
  if (to.meta.public) return true
  const {data} = await authClient.getSession()
  return data ? true : {name: 'login', query: {next: to.fullPath}}
})
