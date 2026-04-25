import React, { useState, useEffect } from 'react';
import { X } from 'lucide-react';
import { collection, getDocs, getDoc, query, where, doc, addDoc, updateDoc, runTransaction, deleteDoc } from 'firebase/firestore';
import { db } from '../firebase';
// 요일 인덱스 매핑
const weekDays = ['일', '월', '화', '수', '목', '금', '토'];

// Firestore에서 가져온 필드가 Date 또는 Timestamp인 경우 모두 Date로 통일합니다.
function normalizeDate(value) {
  if (value instanceof Date) return value;
  if (value?.toDate instanceof Function) return value.toDate();
  return new Date(value);
}

// 주 단위로 날짜를 밀어야 할 때 사용합니다.
function addWeeks(date, weeks) {
  const result = new Date(date);
  result.setDate(result.getDate() + weeks * 7);
  return result;
}

// 시작 시간 기준으로 레슨 목록을 정렬합니다.
function sortLessonsByStart(lessons) {
  return [...lessons].sort((a, b) => normalizeDate(a.start) - normalizeDate(b.start));
}

// 레슨 제목 끝의 숫자 회차를 분리해서 기본 제목만 남깁니다.
function buildTitleBase(title) {
  return title?.replace(/\s*\d+$/, '').trim() || '';
}

// 같은 패키지 내 남은 레슨에 대해 회차 제목을 1부터 다시 붙입니다.
function renameLessonTitles(lessons, name) {
  lessons.forEach((lesson, index) => {
    const baseTitle = buildTitleBase(lesson.title || name);
    lesson.title = `${baseTitle} ${index + 1}`;
  });
}

// 학생 문서를 조회합니다.
async function fetchStudent(db, studentId) {
  const studentRef = doc(db, 'students', studentId);
  const snapshot = await getDoc(studentRef);
  return snapshot.exists() ? snapshot.data() : null;
}

// 특정 학생의 레슨들을 모두 조회합니다.
async function fetchLessonsByStudent(db, studentId) {
  const lessonsQuery = query(collection(db, 'lessons'), where('studentId', '==', studentId));
  const lessonsSnapshot = await getDocs(lessonsQuery);
  return lessonsSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

// 같은 패키지 번호를 가진 레슨들만 추출하고 시작일 기준으로 정렬합니다.
function getPackageLessons(lessons, packageNumber) {
  return sortLessonsByStart(lessons.filter(lesson => lesson.packageNumber === packageNumber));
}

/**
 * baseDate 이후에 가능한 수업 요일 중 가장 가까운 날짜를 반환
 *
 * @param {Date} baseDate - 기준 날짜
 * @param {Array} lessonTimes - 수업 시간 배열 (예: [{ day: '월', time: '16:00' }, ...])
 * @param {string} frequency - 예: 'weekly-1', 'weekly-2'
 * @returns {Date} - 다음 수업 날짜
 */
function getNextLessonDate(baseDate, lessonTimes, frequency) {
  const weekInterval = parseInt(frequency.split('-')[1] || '1', 10);
  const candidates = [];

  lessonTimes.forEach(lt => {
    if (!lt.day || !lt.time) return;

    const [hour, minute] = lt.time.split(':').map(Number);
    const dayIndex = weekDays.indexOf(lt.day);
    if (dayIndex === -1) return;

    const candidate = new Date(baseDate);
    candidate.setHours(hour, minute, 0, 0);

    const baseDay = baseDate.getDay(); // 기준 날짜의 요일
    const baseTime = baseDate.getHours() * 60 + baseDate.getMinutes();
    const candidateTime = hour * 60 + minute;

    let daysToAdd = dayIndex - baseDay;

    if (daysToAdd < 0 || (daysToAdd === 0 && candidateTime <= baseTime)) {
      // 이미 지났거나 같은 요일이지만 시간이 지났으면 다음 주로
      daysToAdd += 7 * weekInterval;
    }

    candidate.setDate(baseDate.getDate() + daysToAdd);
    candidates.push(candidate);
  });

  if (candidates.length === 0) {
    return new Date(baseDate.getTime() + 7 * 24 * 60 * 60 * 1000);
  }

  candidates.sort((a, b) => a - b);
  return candidates[0];
}





// 레슨 취소를 처리하는 메인 함수입니다.
// cancelType이 'same-day-cancel'이면 횟수 차감 취소, 'cancelled'이면 횟수 미차감 취소를 적용합니다.
async function handleLessonCancel(event, db, cancelType = 'cancelled') {
  try {
    const cancelledStart = normalizeDate(event.start);
    const studentId = event.studentId;
    const cancelledPackageNumber = event.packageNumber || 1;
    const isCountDeducted = cancelType === 'same-day-cancel';

    const student = await fetchStudent(db, studentId);
    if (!student) {
      throw new Error('학생 정보를 찾을 수 없습니다.');
    }

    const { name = '' } = student;
    const allLessons = await fetchLessonsByStudent(db, studentId);
    const packageLessons = getPackageLessons(allLessons, cancelledPackageNumber);
    const selectedIndex = packageLessons.findIndex(lesson => lesson.id === event.id);

    if (selectedIndex === -1) {
      throw new Error('선택한 패키지 레슨을 찾을 수 없습니다.');
    }

    if (isCountDeducted) {
      // 횟수 차감 취소: 해당 회차만 삭제합니다.
      await deleteDoc(doc(db, 'lessons', event.id));
    } else {
      // 횟수 미차감 취소: 선택된 회차 이후의 모든 레슨(현재 패키지 + 다음 패키지 이상)을 1주일씩 뒤로 밀어 예약을 유지합니다.
      const lessonsToShift = packageLessons.slice(selectedIndex);
      // 더 높은 packageNumber의 모든 레슨(반투명 포함)도 함께 밀어야 합니다.
      const higherPackageLessons = allLessons.filter(lesson => lesson.packageNumber > cancelledPackageNumber);
      const allLessonsToShift = [...lessonsToShift, ...higherPackageLessons];
      
      await Promise.all(
        allLessonsToShift.map(lesson => {
          const newStart = addWeeks(normalizeDate(lesson.start), 1);
          const newEnd = addWeeks(normalizeDate(lesson.end), 1);
          return updateDoc(doc(db, 'lessons', lesson.id), {
            start: newStart,
            end: newEnd,
            updatedAt: new Date(),
          });
        })
      );
    }
  } catch (error) {
    console.error('handleLessonCancel 에러:', error);
    alert('취소 처리 중 오류가 발생했습니다: ' + error.message);
    throw error;
  }
}

const LessonModal = ({ slot, event, students = [], onClose, onSave }) => {
  const [formData, setFormData] = useState({
    studentId: '',
    title: '',
    notes: '',
    status: 'scheduled',
    isPaid: false
  });
  
  const timeOptions = [];
  for (let h = 9; h <= 22; h++) {
    for (let m = 0; m < 60; m += 10) {
      if (h === 22 && m > 0) continue;
      const hour = String(h).padStart(2, '0');
      const minute = String(m).padStart(2, '0');
      timeOptions.push(`${hour}:${minute}`);
    }
  }

  const [startTime, setStartTime] = useState('09:00');
  const [lessonDuration, setLessonDuration] = useState(50);
  const [selectedDay, setSelectedDay] = useState(0);
  
  const weekDays = ['일', '월', '화', '수', '목', '금', '토'];

  useEffect(() => {
    if (event) { // 수정 모드
      setFormData({
        studentId: event.studentId || '',
        title: event.title || '',
        notes: event.notes || '',
        status: event.status || 'scheduled',
        isPaid: event.isPaid || false
      });
      const start = new Date(event.start);
      const end = new Date(event.end);
      const duration = (end.getTime() - start.getTime()) / 60000;
      setLessonDuration([30, 50, 80, 100].includes(duration) ? duration : 50);
      setStartTime(`${String(start.getHours()).padStart(2, '0')}:${String(start.getMinutes()).padStart(2, '0')}`);
      setSelectedDay(start.getDay());
    } else if (slot) { // 생성 모드
      const start = new Date(slot.start);
      const roundedMinutes = Math.floor(start.getMinutes() / 10) * 10;
      setStartTime(`${String(start.getHours()).padStart(2, '0')}:${String(roundedMinutes).padStart(2, '0')}`);
      setSelectedDay(start.getDay());
      // Reset form data for new lesson
      setFormData({ studentId: '', title: '', notes: '', status: 'scheduled', isPaid: false });
    }
  }, [event, slot]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    
    const baseDate = event ? new Date(event.start) : new Date(slot.start);
    const [hours, minutes] = startTime.split(':');
    const finalStart = new Date(baseDate);
    
    // 요일 변경 시 날짜 조정
    const dayDiff = selectedDay - finalStart.getDay();
    finalStart.setDate(finalStart.getDate() + dayDiff);
    finalStart.setHours(parseInt(hours, 10), parseInt(minutes, 10), 0, 0);

    const finalEnd = new Date(finalStart.getTime() + lessonDuration * 60000);

    try {
      if (!event) {
        await runTransaction(db, async (transaction) => {
          const studentRef = doc(db, "students", formData.studentId);
          const studentDoc = await transaction.get(studentRef);

          if (!studentDoc.exists()) throw "Student document does not exist!";
          
          const currentRemaining = studentDoc.data().remainingLessons;
          if (currentRemaining <= 0) throw "No remaining lessons!";

          const newRemaining = currentRemaining - 1;
          transaction.update(studentRef, { remainingLessons: newRemaining });

          const lessonData = {
            ...formData,
            start: finalStart,
            end: finalEnd,
            createdAt: new Date(),
            updatedAt: new Date()
          };
          const newLessonRef = doc(collection(db, "lessons"));
          transaction.set(newLessonRef, lessonData);
        });
      } else {
        // 레슨 수정 모드: 상태가 취소로 선택된 경우 취소 전용 로직을 실행합니다.
        if (formData.status === 'cancelled' || formData.status === 'same-day-cancel') {
          console.log('취소 처리 시작:', event, 'cancelType=', formData.status);
          await handleLessonCancel(event, db, formData.status);
          console.log('취소 처리 완료');
        } else {
          const lessonData = {
            ...formData,
            start: finalStart,
            end: finalEnd,
            updatedAt: new Date()
          };
          await updateDoc(doc(db, 'lessons', event.id), lessonData);
        }
      }
      onSave();
    } catch (error) {
      console.error('Error saving lesson:', error);
      if (error === "No remaining lessons!") {
        alert('남은 수업 횟수가 없습니다. 먼저 학생 정보에서 수업 패키지를 갱신해주세요.');
      } else {
        alert('레슨 정보 저장 중 오류가 발생했습니다.');
      }
    }
  };
  
  const handleChange = (e) => {
    const { name, value, type, checked } = e.target;
    if (type === 'checkbox') {
      setFormData(prev => ({ ...prev, [name]: checked }));
    } else {
      setFormData(prev => ({ ...prev, [name]: value }));
    }
  };

  const handleStudentChange = (e) => {
    const studentId = e.target.value;
    const student = students.find(s => s.id === studentId);
    
    setFormData(prev => ({
      ...prev,
      studentId,
      title: student ? `${student.name} 레슨` : ''
    }));
  };

  const selectedStudent = (students || []).find(student => student.id === formData.studentId);
  
  let displayEndTime = '--:--';
  const baseDateForDisplay = event?.start || slot?.start;
  if (baseDateForDisplay) {
    const [hours, minutes] = startTime.split(':');
    const startForDisplay = new Date(baseDateForDisplay);
    const dayDiff = selectedDay - startForDisplay.getDay();
    startForDisplay.setDate(startForDisplay.getDate() + dayDiff);
    startForDisplay.setHours(parseInt(hours, 10), parseInt(minutes, 10), 0, 0);
    const endForDisplay = new Date(startForDisplay.getTime() + lessonDuration * 60000);
    displayEndTime = `${String(endForDisplay.getHours()).padStart(2, '0')}:${String(endForDisplay.getMinutes()).padStart(2, '0')}`;
  }

  // 1. 결제 완료 버튼 노출 조건
  const isFirstPendingOfSecondPackage = event && event.isSecondPackage && !event.isPaid && event.title.match(/\d+$/)?.[0] === '1';

  // 2. 결제 완료 처리 함수
  const handleConfirmPayment = async () => {
    if (!event) return;
    
    try {
      // 학생 정보 및 레슨 데이터 가져오기
      const [studentSnapshot, lessonsSnapshot] = await Promise.all([
        getDocs(collection(db, 'students')),
        getDocs(collection(db, 'lessons'))
      ]);
      
      const student = studentSnapshot.docs.find(doc => doc.id === event.studentId)?.data();
      if (!student) {
        alert('학생 정보를 찾을 수 없습니다.');
        return;
      }
      
      const { numberOfPackage = 4, totalLessons = 8, lessonTimes = [], lessonDuration = 50, name = '', frequency = 'weekly-1' } = student;
      
      // 해당 학생의 모든 반투명 레슨 가져오기
      const allLessons = lessonsSnapshot.docs
        .map(doc => ({ id: doc.id, ...doc.data() }))
        .filter(l => l.studentId === event.studentId && l.isSecondPackage && !l.isPaid)
        .sort((a, b) => {
          const aStart = a.start instanceof Date ? a.start : a.start.toDate();
          const bStart = b.start instanceof Date ? b.start : b.start.toDate();
          return aStart - bStart;
        });
      
      // 클릭한 레슨 찾기
      const clickedStart = event.start instanceof Date ? event.start : event.start.toDate();
      const clickedIdx = allLessons.findIndex(l => {
        const lessonStart = l.start instanceof Date ? l.start : l.start.toDate();
        return Math.abs(clickedStart.getTime() - lessonStart.getTime()) < 1000;
      });
      
      if (clickedIdx === -1) {
        alert('해당 레슨을 찾을 수 없습니다.');
        return;
      }
      
      // 패키지 시작 인덱스 계산
      const packageStartIdx = Math.floor(clickedIdx / numberOfPackage) * numberOfPackage;
      const thisPackage = allLessons.slice(packageStartIdx, packageStartIdx + numberOfPackage);
      
      if (thisPackage.length < numberOfPackage) {
        alert(`패키지 레슨이 부족합니다. (필요: ${numberOfPackage}, 실제: ${thisPackage.length})`);
        return;
      }
      
      // 배치 작업
      const batch = [];
      
      // 1) 현재 패키지 불투명화
      thisPackage.forEach(lesson => {
        batch.push(updateDoc(doc(db, 'lessons', lesson.id), { 
          isPaid: true, 
          isSecondPackage: false 
        }));
      });
      
      // 2) 다음 패키지 생성
      const lastLesson = thisPackage[thisPackage.length - 1];
      const lastStartDate = lastLesson.start instanceof Date ? lastLesson.start : lastLesson.start.toDate();
      const weekDays = ['일', '월', '화', '수', '목', '금', '토'];
      const weekInterval = frequency === 'biweekly' ? 2 : 1;

      let created = 0, week = 0;
      while (created < numberOfPackage) {
        for (let i = 0; i < lessonTimes.length && created < numberOfPackage; i++) {
          const lessonTime = lessonTimes[i];
          if (!lessonTime.time) continue;
          
          const [hours, minutes] = lessonTime.time.split(':').map(Number);
          const dayOfWeek = weekDays.indexOf(lessonTime.day);
          
          const startDate = new Date(lastStartDate);
          startDate.setDate(startDate.getDate() + (week + 1) * weekInterval * 7);
          startDate.setDate(startDate.getDate() - startDate.getDay() + dayOfWeek);
          startDate.setHours(hours, minutes, 0, 0);
          
          const endDate = new Date(startDate);
          endDate.setMinutes(startDate.getMinutes() + lessonDuration);
          
          // 다음 패키지 번호 계산 (기존 최대 packageNumber + 1)
          const nextPackageNumber = Math.max(...allLessons.map(l => l.packageNumber || 1)) + 1;
          
          const newLesson = {
            studentId: event.studentId,
            title: `${name} ${created + 1}`,
            start: startDate,
            end: endDate,
            status: 'scheduled',
            isTrial: false,
            isSecondPackage: true,
            isPaid: false,
            packageNumber: nextPackageNumber,
            createdAt: new Date(),
            updatedAt: new Date()
          };
          
          batch.push(addDoc(collection(db, 'lessons'), newLesson));
          created++;
        }
        week++;
      }
      
      await Promise.all(batch);
      onSave();
    } catch (error) {
      console.error('결제 완료 오류:', error);
      alert('결제 완료 처리 중 오류가 발생했습니다.');
    }
  };

  return (
    <div className="modal-overlay">
      <div className="modal">
        <div className="modal-header">
          <h2>{event ? '취소/변경' : '새 레슨 추가'}</h2>
          <button className="close-button" onClick={onClose}>
            <X size={20} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="modal-form">
          {!event && (
            <>
              <div className="form-group">
                <label htmlFor="studentId">학생 *</label>
                <select
                  id="studentId"
                  name="studentId"
                  value={formData.studentId}
                  onChange={handleStudentChange}
                  required
                >
                  <option value="">학생을 선택하세요</option>
                  {Array.isArray(students) && students.map(student => (
                    <option key={student.id} value={student.id}>
                      {student.name} ({student.remainingLessons || 0}회 남음)
                    </option>
                  ))}
                </select>
              </div>

              {selectedStudent && (
                <div className="student-info">
                  <p><strong>레슨 타입:</strong> {selectedStudent.lessonType}</p>
                  <p><strong>남은 수업:</strong> {selectedStudent.remainingLessons || 0}회</p>
                </div>
              )}

              <div className="form-group">
                <label htmlFor="title">레슨 제목</label>
                <input
                  type="text"
                  id="title"
                  name="title"
                  value={formData.title}
                  onChange={handleChange}
                  placeholder="레슨 제목을 입력하세요"
                />
              </div>
            </>
          )}

          {event && (
            <>
              <div className="form-group">
                <label htmlFor="status">취소</label>
                <select
                  id="status"
                  name="status"
                  value={formData.status}
                  onChange={handleChange}
                  required
                >
                  <option value="scheduled">--</option>
                  <option value="cancelled">취소(횟수 미차감)</option>
                  <option value="same-day-cancel">당일캔슬(횟수 차감)</option>
                </select>
              </div>
              
              <hr style={{ margin: '20px 0', border: 'none', borderTop: '1px solid #ddd' }} />
              
              <h3 style={{ margin: '0 0 15px 0', fontSize: '16px', fontWeight: '600' }}>변경</h3>
            </>
          )}



          <div className="form-row">
            <div className="form-group">
              <label htmlFor="selectedDay">요일</label>
              <select
                id="selectedDay"
                value={selectedDay}
                onChange={(e) => setSelectedDay(Number(e.target.value))}
                required
              >
                {weekDays.map((day, index) => (
                  <option key={index} value={index}>{day}</option>
                ))}
              </select>
            </div>
            <div className="form-group">
              <label htmlFor="startTime">시작 시간</label>
              <select
                id="startTime"
                value={startTime}
                onChange={(e) => setStartTime(e.target.value)}
                required
              >
                {timeOptions.map(time => <option key={time} value={time}>{time}</option>)}
              </select>
            </div>
            <div className="form-group">
              <label htmlFor="lessonDuration">수업 시간</label>
              <select
                id="lessonDuration"
                value={lessonDuration}
                onChange={(e) => setLessonDuration(Number(e.target.value))}
                required
              >
                <option value={30}>30분</option>
                <option value={50}>50분</option>
                <option value={80}>80분</option>
                <option value={100}>100분</option>
              </select>
            </div>
          </div>
          
          <div className="form-group">
            <label>종료 시간 (자동 계산)</label>
            <input
              type="text"
              value={displayEndTime}
              readOnly
              className="readonly-input"
            />
          </div>

          <div className="form-group">
            <label htmlFor="notes">메모</label>
            <textarea
              id="notes"
              name="notes"
              value={formData.notes}
              onChange={handleChange}
              rows={3}
              placeholder="레슨 관련 참고사항"
            />
          </div>

          <div className="modal-actions">
            <button type="button" className="cancel-button" onClick={onClose}>
              취소
            </button>
            {isFirstPendingOfSecondPackage && (
              <button type="button" className="save-button" onClick={handleConfirmPayment}>
                결제 완료
              </button>
            )}
            <button type="submit" className="save-button" disabled={!event && !formData.studentId}>
              {event ? '확인' : '저장'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default LessonModal; 