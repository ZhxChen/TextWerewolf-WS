import { GAME_WIN_CONDITION } from '@shared/enums.js'

/**
 * 胜利规则文案的唯一来源：大厅创建弹窗、房间页页头和房间卡片都从这里取，
 * 避免在不同页面各写一套 1/2 与措辞。
 */
export const WIN_CONDITION_OPTIONS = [
  {
    value: GAME_WIN_CONDITION.KILL_HALF_ROLE,
    label: '屠边',
    desc: '神职或平民任一边全部出局，狼人胜利'
  },
  {
    value: GAME_WIN_CONDITION.KILL_ALL,
    label: '屠城',
    desc: '好人阵营全部出局，狼人胜利'
  }
]

export const DEFAULT_WIN_CONDITION = GAME_WIN_CONDITION.KILL_HALF_ROLE

export function getWinConditionLabel(value) {
  const matched = WIN_CONDITION_OPTIONS.find((option) => option.value === Number(value))
  return matched ? matched.label : WIN_CONDITION_OPTIONS[0].label
}
