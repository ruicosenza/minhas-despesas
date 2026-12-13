// Configuração do app. Só o Client ID precisa ser preenchido (veja LEIA-ME.md).
// O Client ID não é segredo: ele só funciona nas origens autorizadas no Google Cloud.
window.APP_CONFIG = {
  googleClientId: '422674917523-rnu9t74cie42l57ld4br3kb3p25q78lc.apps.googleusercontent.com',
  dataFileName: 'minhas-despesas-dados.json', // arquivo onde os lançamentos ficam no seu Drive
  importFolder: 'Contabilidade'              // pasta do Drive de onde vêm os extratos (OFX/CSV)
};
