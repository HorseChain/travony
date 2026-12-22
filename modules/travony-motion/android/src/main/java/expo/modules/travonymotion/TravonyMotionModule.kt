package expo.modules.travonymotion

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.PowerManager
import android.os.SystemClock
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlin.math.sqrt

private const val WINDOW_MS = 10_000L
private const val SAMPLE_GAP_MS = 90L
private const val PEAK_EVERY_MS = 2_000L
private const val MIN_READINGS = 20

/**
 * How much the phone shakes, for Tap to Verify. expo-sensors stops listening when the app
 * leaves the screen; this keeps listening until stop() (the location service keeps the app alive).
 */
class TravonyMotionModule : Module() {
  private val times = ArrayDeque<Long>()
  private val values = ArrayDeque<Double>()
  private var peak: Double? = null
  private var lastPeakAt = 0L
  private var manager: SensorManager? = null
  private var wakeLock: PowerManager.WakeLock? = null

  private val listener = object : SensorEventListener {
    override fun onSensorChanged(event: SensorEvent) {
      val x = event.values[0].toDouble()
      val y = event.values[1].toDouble()
      val z = event.values[2].toDouble()
      add(sqrt(x * x + y * y + z * z)) // m/s2, gravity included, as the web page measures it
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
  }

  override fun definition() = ModuleDefinition {
    Name("TravonyMotion")

    Function("start") { maxMs: Double -> begin(maxMs.toLong()) }
    Function("stop") { end() }
    Function("read") { read() }

    OnDestroy { end() }
  }

  /** False when the phone has no motion sensor. maxMs releases the wake lock even if stop never comes. */
  @Synchronized
  private fun begin(maxMs: Long): Boolean {
    if (manager != null) return true
    val context = appContext.reactContext?.applicationContext ?: throw Exceptions.ReactContextLost()
    val sensors = context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager ?: return false
    val accelerometer = sensors.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) ?: return false
    if (!sensors.registerListener(listener, accelerometer, 100_000)) return false
    manager = sensors
    val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
    wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "travony:verify").apply {
      setReferenceCounted(false)
      acquire(maxMs)
    }
    return true
  }

  @Synchronized
  private fun end() {
    manager?.unregisterListener(listener)
    manager = null
    wakeLock?.let { if (it.isHeld) it.release() }
    wakeLock = null
    times.clear()
    values.clear()
    peak = null
  }

  @Synchronized
  private fun add(value: Double) {
    val now = SystemClock.elapsedRealtime()
    if (times.isNotEmpty() && now - times.last() < SAMPLE_GAP_MS) return
    times.addLast(now)
    values.addLast(value)
    trim(now)
    if (now - lastPeakAt >= PEAK_EVERY_MS) {
      lastPeakAt = now
      variance()?.let { peak = maxOf(peak ?: 0.0, it) }
    }
  }

  private fun trim(now: Long) {
    while (times.isNotEmpty() && now - times.first() > WINDOW_MS) {
      times.removeFirst()
      values.removeFirst()
    }
  }

  private fun variance(): Double? {
    if (values.size < MIN_READINGS) return null
    val mean = values.sum() / values.size
    return values.sumOf { (it - mean) * (it - mean) } / values.size
  }

  /** The last 10 seconds, and the most motion in any 10 seconds since the previous reading. */
  @Synchronized
  private fun read(): Map<String, Any?> {
    trim(SystemClock.elapsedRealtime())
    val now = variance()
    val most = if (now == null) null else maxOf(peak ?: 0.0, now)
    if (now != null) peak = null
    return mapOf("running" to (manager != null), "variance" to now, "peak" to most)
  }
}
