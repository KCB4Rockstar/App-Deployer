import {createApp} from 'vue'
import {VueQueryPlugin, QueryClient} from '@tanstack/vue-query'
import App from './App.vue'
import {router} from './router'
import './style.css'

const queryClient = new QueryClient({
  defaultOptions: {queries: {staleTime: 10_000, retry: 1, refetchOnWindowFocus: true}},
})

createApp(App).use(router).use(VueQueryPlugin, {queryClient}).mount('#app')
