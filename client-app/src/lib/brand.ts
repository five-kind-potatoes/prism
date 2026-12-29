/** 시연용 가상 회사. 직원 화면에는 Prism이라는 이름을 보이지 않는다 */
export const APP_NAME = "정글컴퍼니 AI";

/** 모델 선택에 보일 이름. 보낼 때는 원래 별칭을 쓴다 */
export function aliasLabel(alias: string): string {
  return alias.replace(/^prism-(?=.)/, "");
}
