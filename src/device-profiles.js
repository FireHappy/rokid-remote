// Rokid Remote —— 设备能力配置表（按设备型号/名称识别 Rokid 设备能力）
//
// 只有表里命中的 Rokid 设备才具备 MRC 与 UXR 控制器能力；其它普通 Android 设备
// （手机等）默认只走 scrcpy 投屏 + scrcpy 控制（触摸注入），不展示/不启用 MRC 与 UXR。
// 新机型只需在 ROKID_DEVICE_PROFILES 里追加一条。

export const ROKID_DEVICE_PROFILES = Object.freeze([
  {
    id: 'station3',
    name: 'Rokid Station 3',
    models: ['RG-station3', 'RG_station3'],
    names: ['station3', 'rg-station3', 'rg_station3'],
    capabilities: { mrc: true, uxr: true },
  },
])

function normalize(value) {
  return String(value || '').trim().toLowerCase()
}

export function matchDeviceProfile(info) {
  const model = normalize(info && info.model)
  const name = normalize(info && info.name)
  if (!model && !name) return null
  return (
    ROKID_DEVICE_PROFILES.find((profile) => {
      const models = Array.isArray(profile.models) ? profile.models.map(normalize) : []
      const names = Array.isArray(profile.names) ? profile.names.map(normalize) : []
      return (model && models.includes(model)) || (name && names.includes(name))
    }) || null
  )
}

/** 设备能力：普通 Android 设备也始终支持 scrcpy 投屏与 scrcpy 控制 */
export function deviceCapabilities(info) {
  const profile = matchDeviceProfile(info)
  const rokid = Boolean(profile)
  return {
    profile: profile ? profile.id : 'generic',
    profileName: profile ? profile.name : '通用 Android 设备',
    rokid,
    mrc: Boolean(rokid && profile.capabilities && profile.capabilities.mrc),
    uxr: Boolean(rokid && profile.capabilities && profile.capabilities.uxr),
    scrcpy: true,
    scrcpyControl: true,
    control: rokid ? 'uxr+scrcpy' : 'scrcpy',
  }
}
