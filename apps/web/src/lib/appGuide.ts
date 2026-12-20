// The app guide (docs/APP-GUIDE.md), built into the page so it can be downloaded from the dashboard: how to make a repo
// deployable by App Deployer. It's the copy from the dashboard's own version, so it matches what this version expects.
import guide from '../../../../docs/APP-GUIDE.md?raw'

export function downloadAppGuide() {
  const url = URL.createObjectURL(new Blob([guide], {type: 'text/markdown;charset=utf-8'}))
  const a = document.createElement('a')
  a.href = url
  a.download = 'APP-GUIDE.md'
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
