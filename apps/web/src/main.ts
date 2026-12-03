import {createApp} from 'vue'
import {VueQueryPlugin, QueryClient} from '@tanstack/vue-query'
import App from './App.vue'
import {router} from './router'
import './style.css'
import {queryCache} from './lib/queryErrors'

const queryClient = new QueryClient({
  queryCache,
  defaultOptions: {queries: {staleTime: 10_000, retry: 1, refetchOnWindowFocus: true}},
})

createApp(App).use(router).use(VueQueryPlugin, {queryClient}).mount('#app')
