import React, { useState, useEffect } from 'react';
import { Platform, View, Text, ScrollView, ActivityIndicator } from 'react-native';
import { useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { useAuth } from '@/auth/AuthContext';
import { RoundButton } from '@/components/RoundButton';
import { Typography } from '@/constants/Typography';
import { encodeBase64 } from '@/encryption/base64';
import { generateAuthKeyPair, authQRStart } from '@/auth/authQRStart';
import { authQRWait } from '@/auth/authQRWait';
import { t } from '@/text';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { QRCode } from '@/components/qr/QRCode';

const QR_SIZE = 260;

const stylesheet = StyleSheet.create((theme) => ({
    scrollView: {
        flex: 1,
        backgroundColor: Platform.select({ web: theme.colors.surface, default: 'transparent' }),
    },
    container: {
        flexGrow: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 16,
        paddingVertical: 24,
    },
    instruction: {
        ...Typography.default(),
        fontSize: 17,
        lineHeight: 22,
        color: theme.colors.text,
        textAlign: 'center',
        marginBottom: 8,
    },
    path: {
        ...Typography.default(),
        fontSize: 15,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        marginBottom: 32,
    },
    qrPlaceholder: {
        width: QR_SIZE,
        height: QR_SIZE,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 16,
        backgroundColor: Platform.select({ web: theme.colors.surface, default: theme.colors.surfaceHigh }),
    },
    qrFrame: {
        padding: 12,
        borderRadius: 16,
        backgroundColor: 'white',
    },
    buttonContainer: {
        width: 280,
        maxWidth: '100%',
        marginTop: 32,
    },
}));

/**
 * Restore by scanning from another phone that already has the account.
 * The QR here is scanned by the other device, not by this one.
 */
export default function Restore() {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const auth = useAuth();
    const router = useRouter();
    const [state, setState] = useState<'starting' | 'waiting' | 'failed'>('starting');
    const [keypair, setKeypair] = useState(generateAuthKeyPair);
    const focused = useIsFocused();

    useEffect(() => {
        if (!focused) return;
        let cancelled = false;
        async function start() {
            setState('starting');
            const started = await authQRStart(keypair);
            if (cancelled) return;
            if (!started) return setState('failed');
            setState('waiting');
            const credentials = await authQRWait(keypair, undefined, () => cancelled);
            if (cancelled) return;
            if (!credentials) return setState('failed');
            await auth.login(credentials.token, encodeBase64(credentials.secret, 'base64url'));
            if (!cancelled) router.dismissTo('/');
        }
        start().catch(() => { if (!cancelled) setState('failed'); });
        return () => { cancelled = true; };
    }, [keypair, focused]);

    return (
        <ScrollView style={styles.scrollView} contentContainerStyle={styles.container}>
            <Text style={styles.instruction}>{t('onboarding.restoreScan')}</Text>
            <Text style={styles.path}>{t('onboarding.restoreScanPath')}</Text>
            {state === 'waiting' ? (
                <View style={styles.qrFrame}>
                    <QRCode
                        data={'happy:///account?' + encodeBase64(keypair.publicKey, 'base64url')}
                        size={QR_SIZE}
                        foregroundColor={'black'}
                        backgroundColor={'white'}
                    />
                </View>
            ) : (
                <View style={styles.qrPlaceholder}>
                    {state === 'failed' ? <>
                        <Text style={styles.instruction} accessibilityRole="alert">{t('errors.authenticationFailed')}</Text>
                        <RoundButton title={t('errors.tryAgain')} onPress={() => setKeypair(generateAuthKeyPair())} />
                    </> : <ActivityIndicator size="small" color={theme.colors.text} />}
                </View>
            )}
            <View style={styles.buttonContainer}>
                <RoundButton
                    size="normal"
                    display="inverted"
                    title={t('onboarding.restoreUseKey')}
                    onPress={() => router.push('/restore/manual')}
                />
            </View>
        </ScrollView>
    );
}
