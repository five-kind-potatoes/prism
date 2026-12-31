// 큰 메뉴와 세부 메뉴. 이름과 순서는 팀 MVP 설계의 관리자 기능리스트를 따른다. 내 페이지, 보안 예외 신청, 가드레일, 모델 별칭, Prism 키 관리는 나중에 더했다. 조직은 설정하는 순서(조직, 사람, 권한)로 바꿨다.
export const MENU: { name: string; pages: string[] }[] = [
  { name: '홈', pages: ['홈'] },
  { name: '내 페이지', pages: ['내 페이지'] },
  { name: '보안 예외 신청', pages: ['보안 예외 신청'] },
  { name: '예산', pages: ['예산 배분', '예산 신청', '승인규칙'] },
  { name: '조직', pages: ['조직관리', '사용자관리', '권한관리', '사업관리'] },
  { name: 'AI 모델관리', pages: ['AI 상태', 'AI 모델관리', '모델 별칭', 'Auto Router', 'AI모델 품질관리'] },
  { name: '감사', pages: ['기록총괄', 'AI 사용 기록', '작업 기록', '신청 및 승인기록'] },
  { name: '보안', pages: ['보안총괄', '가드레일', 'Prism 키 관리', '로그인 관리', '민감정보 차단내역', '보안 예외 관리'] },
  { name: '정책', pages: ['정책총괄', '정책관리'] },
  { name: '통계', pages: ['통계총괄', '모델별 통계', '조직별통계', '오류통계', '보안통계'] },
]

/** 화면 주소. id를 붙이면 그 신청이나 조직이 바로 열린다. 예: #예산/예산 신청/12 */
export const pageLink = (page: string, id?: number | string) => `#${encodeURI(page)}${id === undefined ? '' : `/${id}`}`
