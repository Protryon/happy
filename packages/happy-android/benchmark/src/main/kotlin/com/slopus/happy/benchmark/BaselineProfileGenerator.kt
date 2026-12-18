package com.slopus.happy.benchmark

import androidx.benchmark.macro.junit4.BaselineProfileRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import android.os.SystemClock
import com.slopus.happy.benchmark.BenchApp.awaitHome
import com.slopus.happy.benchmark.BenchApp.seed
import com.slopus.happy.benchmark.BenchApp.seedCli
import com.slopus.happy.benchmark.BenchApp.streamCli
import androidx.test.uiautomator.Direction
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The app's Baseline and startup profiles (research/cold-start.md): a cold
 * start to home with the fixture account, a chat opened from it and back;
 * and a Happy CLI chat (ChatList, markdown, the normalizer and reducer, the
 * store's message reads) opened, scrolled and streamed into.
 *
 * `./gradlew :app:generateBaselineProfile` with the Fold attached writes
 * app/src/main/generated/baselineProfiles; commit what it writes.
 */
@RunWith(AndroidJUnit4::class)
class BaselineProfileGenerator {
    @get:Rule
    val rule = BaselineProfileRule()

    @Test
    fun startToHomeAndChat() = rule.collect(
        packageName = BenchApp.packageName,
        includeInStartupProfile = true,
    ) {
        seed()
        startActivityAndWait()
        awaitHome()
        device.findObject(By.text(BenchApp.HOME_ROW)).click()
        // The chat's composer: the page has come up.
        device.wait(Until.gone(By.text("Release Notes")), BenchApp.TIMEOUT)
        device.waitForIdle()
        device.pressBack()
        awaitHome()
    }

    /**
     * A Happy CLI chat: opened from home, scrolled back through its history
     * and down again, then followed while messages stream in. Not in the
     * startup profile: none of it is on the way to the first frame.
     */
    @Test
    fun cliChat() = rule.collect(
        packageName = BenchApp.packageName,
        includeInStartupProfile = false,
    ) {
        seedCli()
        startActivityAndWait()
        checkNotNull(device.wait(Until.findObject(By.text(BenchApp.CLI_CHAT)), BenchApp.TIMEOUT)) { "Home has no CLI chat" }.click()
        // The chat's newest messages: its list has drawn.
        check(device.wait(Until.hasObject(By.textContains("Looking at")), BenchApp.TIMEOUT)) { "The chat's messages never showed" }
        device.waitForIdle()
        val list = checkNotNull(device.wait(Until.findObject(By.scrollable(true)), BenchApp.TIMEOUT)) { "The chat has no list" }
        // Back through history (the list is inverted: older is up), then to the newest again.
        repeat(6) {
            list.fling(Direction.UP)
            SystemClock.sleep(300)
        }
        repeat(6) {
            list.fling(Direction.DOWN)
            SystemClock.sleep(300)
        }
        streamCli()
        SystemClock.sleep(1_000)
        device.pressBack()
        check(device.wait(Until.hasObject(By.text(BenchApp.CLI_CHAT)), BenchApp.TIMEOUT)) { "Back didn't return home" }
    }

    /** Common pushes belong in the baseline profile, not the cold-start dex layout. */
    @Test
    fun navigation() = rule.collect(
        packageName = BenchApp.packageName,
        includeInStartupProfile = false,
    ) {
        seed()
        startActivityAndWait()
        awaitHome()
        openSettings()
        check(device.wait(Until.hasObject(By.text("Appearance")), BenchApp.TIMEOUT))
        SystemClock.sleep(750)
        device.pressBack()
        awaitHome()
        SystemClock.sleep(750)
        device.findObject(By.text("Artifacts")).click()
        check(device.wait(Until.gone(By.text("Release Notes")), BenchApp.TIMEOUT))
        SystemClock.sleep(750)
        device.pressBack()
        awaitHome()
        SystemClock.sleep(750)
        device.findObject(By.text(BenchApp.HOME_ROW)).click()
        check(device.wait(Until.gone(By.text("Release Notes")), BenchApp.TIMEOUT))
        SystemClock.sleep(750)
        checkNotNull(device.wait(Until.findObject(By.text(BenchApp.HOME_ROW)), BenchApp.TIMEOUT)).click()
        check(device.wait(Until.hasObject(By.text("Model")), BenchApp.TIMEOUT))
        SystemClock.sleep(750)
        device.pressBack()
        SystemClock.sleep(750)
        device.pressBack()
        awaitHome()
        SystemClock.sleep(750)
    }
}
