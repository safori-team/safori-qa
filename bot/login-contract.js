// 검토 시점 Front cdc87666 / Server 6f130227. 이미 받은 Git 트리로 파일 버전을
// 대조한다. 허용 목록 밖 파일 본문을 읽거나 모델에 전달하지 않는다.
// 변경된 항목은 다시 검토하기 전까지 확인된 구현으로 설명하지 않는다.
const front = {
  'entities/user/api/handler.ts': '93fab7cb3a0904d499f7fe6ca19fec525c4d9192',
  'entities/user/api/schema.ts': 'c860c3266ebfd19dc8e5214b3b8727df7234cff9',
};
const controller = {
  'api/auth/controller/SecurityAccessApiController.java': 'd948234f3611a80ddd9cdd96e3dcc773782ecc88',
  'api/auth/dto/SignInRequest.java': '60847341d27eca3b31270cbf9949a72a55c37951',
};
const lookup = {
  ...controller,
  'api/auth/service/SignInUseCase.java': '49a18d272c80d6bbd5ef0297cd7c616bde1aadda',
  'security/service/BackofficeLoginService.java': '39c323797c0488000b757b6b7404cb726164cc27',
  'security/service/UserTokenServiceImpl.java': '28dbdf96e1199aa0c38facc9da51736b382fa2c0',
  'domain/user/adaptor/UserAdaptorImpl.java': 'b27c108ff3c0b904a6ac8f1b4162d3a248f76139',
  'domain/user/repository/UserRepository.java': '2c18388cf1178920ebebf95ef9d0f90cc5610da7',
  'domain/user/exception/UserHandler.java': '7eaac6f7a39f0a1478699438c77529284b0cbb37',
  'common/exception/ErrorStatus.java': 'd8da8f4751ad92bd93cbeaab127ed105a972d6cd',
};

export const frontRepo = 'safori-team/SAFORI-Front';
export const serverRepo = 'safori-team/SAFORI-Server';

export function loginReview(repo, tree) {
  if (repo !== frontRepo && repo !== serverRepo) return;
  const files = new Map(
    tree.filter((f) => f.mode === '100644' && f.type === 'blob').map((f) => [f.path, f.sha]),
  );
  const prefix = repo === serverRepo ? 'src/main/java/com/safori/' : '';
  const match = (expected) =>
    Object.entries(expected).every(([path, sha]) => files.get(prefix + path) === sha);
  if (repo === serverRepo) return { fields: match(controller), lookup: match(lookup) };
  return {
    fields: match(front),
    screen: match({ 'apps/user/app/(auth)/login.tsx': '2c35587b2ef22f1ed903a4f5ea3e41959dcf8f5f' }),
    reporting: match({ 'shared/axios/axios.method.ts': '283f7786ddc989de79d628c6513cf68d4d4234d3' }),
  };
}
