module.exports = {
    expo: {
        name: 'Happy',
        slug: 'happy-web',
        version: '1.0.0',
        scheme: 'happy',
        platforms: ['web'],
        web: { bundler: 'metro', output: 'single', favicon: './sources/assets/images/favicon.png' },
        plugins: [['expo-router', { root: './sources/app' }]],
        extra: {
            router: { root: './sources/app' },
            app: { consoleLoggingDefault: false, buildCommitSha: process.env.HAPPY_BUILD_COMMIT_SHA },
        },
    },
};
