// 批量删除的二次确认短语比较。
//
// 模板（如「删除 3 个用户」）里的空格用户很难察觉，手输时经常多打或少打，
// 因此比较前去掉所有空白字符（半角、全角空格、不换行空格、换行）。
// 这样「删除 3 个用户」「删除3个用户」「 删除 3 个 用户 」都视为一致。
export function normalizeConfirmText(value) {
  return String(value ?? '').replace(/[\s\u3000\u00a0]+/g, '')
}

export function isConfirmTextMatched(input, expected) {
  return normalizeConfirmText(input) === normalizeConfirmText(expected)
}
